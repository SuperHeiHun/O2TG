import { t } from "./i18n.ts";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import {
  formatAnswerSummary,
  formatPollOptionTexts,
  formatPollQuestion,
  truncateText,
} from "./format.ts";
import type { Logger } from "./logger.ts";
import { isAlreadySettledError } from "./opencode.ts";
import type { BotStore } from "./store.ts";
import { describeError } from "./telegram.ts";
import type {
  BotConfig,
  FormAnswer,
  FormField,
  FormInfo,
  FormOption,
  FormPollRecord,
  FormValue,
  OpenCodePort,
  PollValueType,
  TelegramPort,
} from "./types.ts";

export interface FormRoute {
  chatId: number;
  threadId: number;
  rootSessionID: string;
  /** Present for child sessions: rendered as a subagent prefix. */
  originLabel?: string;
}

type ValueKind = "string" | "number" | "integer" | "boolean" | "multiselect";

type FieldPlan =
  | {
      kind: "poll";
      mode: "single" | "multi";
      valueType: PollValueType;
      optionValues: string[];
      optionLabels: string[];
      customHint: boolean;
    }
  | { kind: "text"; valueKind: ValueKind };

interface ActivePoll {
  record: FormPollRecord;
  /** Latest selection values (multi mode). */
  selectedValues: string[];
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveForm {
  form: FormInfo;
  sessionID: string;
  rootSessionID: string;
  chatId: number;
  threadId: number;
  originLabel?: string;
  answers: FormAnswer;
  skipped: Set<string>;
  fallbackTextFields: Set<string>;
  polls: Map<string, ActivePoll>;
  awaitingTextKey?: string;
  sendingPrompt?: boolean;
  settling: boolean;
  settled: boolean;
  blocked: boolean;
  resetCount: number;
  createdAt: number;
  updatedAt: number;
  seq: number;
  presented: boolean;
  announceOnShow: boolean;
}

export interface FormControllerDeps {
  config: BotConfig;
  port: Pick<OpenCodePort, "replyForm" | "cancelForm">;
  telegram: TelegramPort;
  store: BotStore;
  logger: Logger;
  now?: () => number;
  /** Serialize timer-driven work with the gateway queue. */
  enqueue?: (task: () => Promise<void>) => Promise<void>;
}

type TextValidation = { ok: true; value: FormValue } | { ok: false; error: string };

function fieldTitle(field: FormField): string {
  const title = field.title?.trim();
  return title || field.key;
}

function isFieldVisible(field: FormField, answers: FormAnswer): boolean {
  if (field.hidden === true) return false;
  if (field.type === "external") return false;
  const when = field.when;
  if (!when || when.length === 0) return true;
  for (const condition of when) {
    if (!(condition.key in answers)) return false;
    const actual = answers[condition.key];
    if (actual === undefined) return false;
    if (Array.isArray(actual)) {
      const includes = actual.includes(String(condition.value));
      if (condition.op === "eq" ? !includes : includes) return false;
    } else {
      const equal = actual === condition.value;
      if (condition.op === "eq" ? !equal : equal) return false;
    }
  }
  return true;
}

function matchOption(options: ReadonlyArray<FormOption> | undefined, token: string): string | undefined {
  if (!options || options.length === 0) return undefined;
  const needle = token.trim();
  if (!needle) return undefined;
  const exact = options.find((option) => option.value === needle) ?? options.find((option) => option.label === needle);
  if (exact) return exact.value;
  const lower = needle.toLowerCase();
  const loose =
    options.find((option) => option.value.toLowerCase() === lower) ??
    options.find((option) => option.label.toLowerCase() === lower);
  return loose?.value;
}

function validateStringValue(field: FormField, raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: false, error: t("form.empty") };
  if (typeof field.minLength === "number" && value.length < field.minLength) {
    return { ok: false, error: t("form.minLength", field.minLength) };
  }
  if (typeof field.maxLength === "number" && value.length > field.maxLength) {
    return { ok: false, error: t("form.maxLength", field.maxLength) };
  }
  if (typeof field.pattern === "string" && field.pattern) {
    try {
      if (!new RegExp(field.pattern).test(value)) return { ok: false, error: t("form.pattern", field.pattern) };
    } catch {
      // Invalid pattern in the form definition: let OpenCode validate it.
    }
  }
  switch (field.format) {
    case "email":
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return { ok: false, error: t("form.email") };
      break;
    case "uri":
      try {
        const url = new URL(value);
        if (!url.protocol) return { ok: false, error: t("form.uri") };
      } catch {
        return { ok: false, error: t("form.uri") };
      }
      break;
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
        return { ok: false, error: t("form.date") };
      }
      break;
    case "date-time":
      if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value) || Number.isNaN(Date.parse(value))) {
        return { ok: false, error: t("form.dateTime") };
      }
      break;
    default:
      break;
  }
  return { ok: true, value };
}

function validateMultiSelection(field: FormField, values: ReadonlyArray<string>): string | undefined {
  const required = field.required !== false;
  const min = typeof field.minItems === "number" ? field.minItems : required ? 1 : 0;
  const max = typeof field.maxItems === "number" ? field.maxItems : undefined;
  if (values.length < min) return t("form.minItems", min);
  if (max !== undefined && values.length > max) return t("form.maxItems", max);
  return undefined;
}

function validateTextAnswer(field: FormField, valueKind: ValueKind, raw: string): TextValidation {
  const text = raw.trim();
  if (!text) return { ok: false, error: t("form.required") };

  switch (valueKind) {
    case "boolean": {
      const lower = text.toLowerCase();
      if (["是", "对", "yes", "y", "true", "1"].includes(lower)) return { ok: true, value: true };
      if (["否", "不", "不对", "no", "n", "false", "0"].includes(lower)) return { ok: true, value: false };
      return { ok: false, error: t("form.boolean") };
    }
    case "number":
    case "integer": {
      const n = Number(text);
      if (!Number.isFinite(n)) return { ok: false, error: t("form.number") };
      if (valueKind === "integer" && !Number.isInteger(n)) return { ok: false, error: t("form.integer") };
      if (typeof field.minimum === "number" && n < field.minimum) return { ok: false, error: t("form.minValue", field.minimum) };
      if (typeof field.maximum === "number" && n > field.maximum) return { ok: false, error: t("form.maxValue", field.maximum) };
      return { ok: true, value: n };
    }
    case "multiselect": {
      const tokens = text
        .split(/[\n,，、;；]+/)
        .map((token) => token.trim())
        .filter(Boolean);
      if (tokens.length === 0) return { ok: false, error: t("form.one") };
      const options = field.options ?? [];
      const values: string[] = [];
      for (const token of tokens) {
        const matched = matchOption(options, token);
        let value: string | undefined;
        if (matched !== undefined) value = matched;
        else if (options.length === 0 || field.custom === true) value = token;
        else {
          const labels = options.map((option) => option.label || option.value).join(t("common.separator"));
          return { ok: false, error: t("form.unrecognized", truncateText(token, 40), truncateText(labels, 200)) };
        }
        if (value !== undefined && !values.includes(value)) values.push(value);
      }
      const error = validateMultiSelection(field, values);
      if (error) return { ok: false, error };
      return { ok: true, value: values };
    }
    case "string":
    default: {
      const options = field.options;
      if (options && options.length > 0) {
        const matched = matchOption(options, text);
        if (matched !== undefined) return { ok: true, value: matched };
        if (field.custom === true) return validateStringValue(field, text);
        const labels = options.map((option) => option.label || option.value).join(t("common.separator"));
        return { ok: false, error: t("form.choose", truncateText(labels, 300)) };
      }
      return validateStringValue(field, text);
    }
  }
}

function defaultValueFor(field: FormField): FormValue | undefined {
  const value = field.default;
  if (value === undefined || value === null) return undefined;
  switch (field.type) {
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "string":
      return typeof value === "string" ? value : undefined;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    case "integer":
      return typeof value === "number" && Number.isInteger(value) ? value : undefined;
    case "multiselect":
      return Array.isArray(value) && value.every((item) => typeof item === "string") ? [...(value as string[])] : undefined;
    default:
      return undefined;
  }
}

function pollValueFromRaw(valueType: PollValueType, raw: string): FormValue {
  if (valueType === "boolean") return raw === "true";
  if (valueType === "number" || valueType === "integer") return Number(raw);
  return raw;
}

/**
 * Telegram rendering and answer collection for OpenCode V2 forms (`form.*`
 * events, including the `question` tool).
 */
export class FormController {
  private readonly config: BotConfig;
  private readonly port: Pick<OpenCodePort, "replyForm" | "cancelForm">;
  private readonly telegram: TelegramPort;
  private readonly store: BotStore;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly enqueue: (task: () => Promise<void>) => Promise<void>;
  private readonly activeForms = new Map<string, ActiveForm>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private seq = 0;
  private suppressPromotion = 0;

  constructor(deps: FormControllerDeps) {
    this.config = deps.config;
    this.port = deps.port;
    this.telegram = deps.telegram;
    this.store = deps.store;
    this.logger = deps.logger;
    this.now = deps.now ?? Date.now;
    this.enqueue = deps.enqueue ?? ((task) => task());
  }

  activeCount(): number {
    return this.activeForms.size;
  }

  hasActiveForm(formID: string): boolean {
    return this.activeForms.has(formID);
  }

  activeFormIDs(): string[] {
    return [...this.activeForms.keys()];
  }

  /** Lightweight summaries of the forms currently waiting in a topic. */
  activeFormsInThread(chatId: number, threadId: number): Array<{ formID: string; sessionID: string; title: string }> {
    return this.formsForThread(chatId, threadId).map((active) => ({
      formID: active.form.id,
      sessionID: active.sessionID,
      title: this.formTitle(active.form),
    }));
  }

  // -- helpers --------------------------------------------------------------

  private formTitle(form: FormInfo): string {
    const title = form.title?.trim();
    return title || t("form.title");
  }

  private isResolved(active: ActiveForm, key: string): boolean {
    return key in active.answers || active.skipped.has(key);
  }

  private touch(active: ActiveForm): void {
    active.updatedAt = this.now();
    active.seq = ++this.seq;
  }

  private formsForThread(chatId: number, threadId: number): ActiveForm[] {
    const result: ActiveForm[] = [];
    for (const active of this.activeForms.values()) {
      if (active.chatId === chatId && active.threadId === threadId && !active.settled) result.push(active);
    }
    return result;
  }

  private currentFormForThread(chatId: number, threadId: number): ActiveForm | undefined {
    let best: ActiveForm | undefined;
    for (const active of this.formsForThread(chatId, threadId)) {
      if (!active.presented) continue;
      if (!best || active.seq > best.seq) best = active;
    }
    return best;
  }

  private schedule(task: () => Promise<void>, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.enqueue(async () => {
        try {
          await task();
        } catch (error) {
          this.logger.error("form.timer.failed", { error: describeError(error) });
        }
      });
    }, Math.max(0, ms));
    const maybeUnref = timer as unknown as { unref?: () => void };
    maybeUnref.unref?.();
    this.timers.add(timer);
    return timer;
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  private async safeSend(chatId: number, threadId: number, text: string): Promise<void> {
    try {
      await this.telegram.sendText(chatId, threadId, text);
    } catch (error) {
      this.logger.warn("telegram.send.failed", { chatId, threadId, error: describeError(error) });
    }
  }

  private async safeStopPoll(chatId: number, messageId: number): Promise<void> {
    try {
      await this.telegram.stopPoll(chatId, messageId);
    } catch (error) {
      this.logger.debug("telegram.stop_poll.failed", { chatId, messageId, error: describeError(error) });
    }
  }

  private async safeDeletePoll(pollId: string): Promise<void> {
    try {
      await this.store.deleteFormPoll(pollId);
    } catch (error) {
      this.logger.warn("form.poll.delete_failed", { pollId, error: describeError(error) });
    }
  }

  private async saveProgress(active: ActiveForm): Promise<void> {
    try {
      await this.store.saveFormProgress({
        formID: active.form.id,
        sessionID: active.sessionID,
        answers: active.answers,
        skipped: [...active.skipped],
        updatedAt: this.now(),
      });
    } catch (error) {
      this.logger.warn("form.progress.save_failed", { formID: active.form.id, error: describeError(error) });
    }
  }

  // -- field planning -------------------------------------------------------

  private planFor(active: ActiveForm, field: FormField): FieldPlan {
    if (active.fallbackTextFields.has(field.key)) {
      const valueKind: ValueKind =
        field.type === "boolean"
          ? "boolean"
          : field.type === "multiselect"
            ? "multiselect"
            : field.type === "number"
              ? "number"
              : field.type === "integer"
                ? "integer"
                : "string";
      return { kind: "text", valueKind };
    }
    if (field.type === "boolean") {
      return {
        kind: "poll",
        mode: "single",
        valueType: "boolean",
        optionValues: ["true", "false"],
        optionLabels: [t("common.yes"), t("common.no")],
        customHint: false,
      };
    }
    const options = field.options;
    if (field.type === "string" && options && options.length >= 2 && options.length <= 12) {
      return {
        kind: "poll",
        mode: "single",
        valueType: "string",
        optionValues: options.map((option) => option.value),
        optionLabels: formatPollOptionTexts(options),
        customHint: field.custom === true,
      };
    }
    if (field.type === "multiselect" && options && options.length >= 2 && options.length <= 12) {
      return {
        kind: "poll",
        mode: "multi",
        valueType: "multiselect",
        optionValues: options.map((option) => option.value),
        optionLabels: formatPollOptionTexts(options),
        customHint: field.custom === true,
      };
    }
    const valueKind: ValueKind =
      field.type === "multiselect"
        ? "multiselect"
        : field.type === "number"
          ? "number"
          : field.type === "integer"
            ? "integer"
            : field.type === "boolean"
              ? "boolean"
              : "string";
    return { kind: "text", valueKind };
  }

  private buildTextPrompt(field: FormField, plan: Extract<FieldPlan, { kind: "text" }>): string {
    const lines: string[] = [`📝 ${fieldTitle(field)}`];
    const description = field.description?.trim();
    if (description) lines.push(description);
    if (plan.valueKind === "string" && field.options && field.options.length > 0) {
      const labels = field.options.map((option) => `${option.label || option.value}`).join(t("common.separator"));
      lines.push(t("form.values", truncateText(labels, 300), field.custom === true ? t("form.custom") : ""));
    }
    if (plan.valueKind === "multiselect") {
      if (field.options && field.options.length > 0) {
        const labels = field.options.map((option) => `${option.label || option.value}`).join(t("common.separator"));
        lines.push(t("form.values", truncateText(labels, 300), field.custom === true ? t("form.custom") : ""));
      }
      lines.push(t("form.multiple"));
    }
    if ((plan.valueKind === "number" || plan.valueKind === "integer") && (field.minimum !== undefined || field.maximum !== undefined)) {
      const range: string[] = [];
      if (field.minimum !== undefined) range.push(t("form.min", field.minimum));
      if (field.maximum !== undefined) range.push(t("form.max", field.maximum));
      lines.push(t("form.range", range.join("，")));
    }
    if (plan.valueKind === "boolean") lines.push(t("form.boolean"));
    if (field.required === false) lines.push(t("form.optional"));
    lines.push(t("form.text"));
    lines.push(t("form.commands"));
    return lines.join("\n");
  }

  // -- activation / reconcile ----------------------------------------------

  moveTopic(rootID: string, chatId: number, oldThread: number, newThread: number): void {
    for (const active of this.formsForThread(chatId, oldThread)) {
      if (active.rootSessionID !== rootID) continue;
      active.threadId = newThread;
      if (!active.presented || active.settling) continue;
      if (!active.sendingPrompt) active.awaitingTextKey = undefined;
      const stale = [...active.polls.values()];
      for (const poll of stale) {
        this.clearTimer(poll.timer);
        active.polls.delete(poll.record.fieldKey);
      }
      // Finish the in-flight send before presenting any previously lost prompts.
      void this.enqueue(async () => {
        for (const poll of stale) await this.safeDeletePoll(poll.record.pollId);
        if (!active.settled && !active.settling && active.threadId === newThread) await this.reconcile(active);
      });
    }
  }

  async activate(form: FormInfo, route: FormRoute, options: { hydrated?: boolean } = {}): Promise<void> {
    if (this.activeForms.has(form.id)) return;
    const shouldPresent = !this.formsForThread(route.chatId, route.threadId).some((active) => active.presented);
    const now = this.now();
    const active: ActiveForm = {
      form: { ...form, fields: [...form.fields] },
      sessionID: form.sessionID,
      rootSessionID: route.rootSessionID,
      chatId: route.chatId,
      threadId: route.threadId,
      ...(route.originLabel ? { originLabel: route.originLabel } : {}),
      answers: {},
      skipped: new Set(),
      fallbackTextFields: new Set(),
      polls: new Map(),
      settling: false,
      settled: false,
      blocked: false,
      resetCount: 0,
      createdAt: now,
      updatedAt: now,
      seq: ++this.seq,
      presented: shouldPresent,
      announceOnShow: false,
    };

    let hadPriorState = false;
    try {
      const progress = this.store.getFormProgress(form.id);
      if (progress && progress.sessionID === form.sessionID) {
        hadPriorState = true;
        const keys = new Set(form.fields.map((field) => field.key));
        for (const [key, value] of Object.entries(progress.answers)) {
          if (keys.has(key)) active.answers[key] = value;
        }
        for (const key of progress.skipped) {
          if (keys.has(key)) active.skipped.add(key);
        }
      }
      const existingPolls = this.store.listFormPollsByForm(form.id).filter((record) => record.sessionID === form.sessionID);
      for (const record of existingPolls) {
        hadPriorState = true;
        const field = form.fields.find((candidate) => candidate.key === record.fieldKey);
        if (!field || record.chatId !== route.chatId || record.threadId !== route.threadId) {
          await this.safeDeletePoll(record.pollId);
          await this.safeStopPoll(record.chatId, record.messageId);
          continue;
        }
        active.polls.set(record.fieldKey, { record, selectedValues: [] });
      }
    } catch (error) {
      this.logger.warn("form.restore_failed", { formID: form.id, error: describeError(error) });
    }

    this.activeForms.set(form.id, active);
    this.logger.info("form.activated", {
      formID: form.id,
      sessionID: form.sessionID,
      fields: form.fields.length,
      hydrated: options.hydrated === true,
      restored: hadPriorState,
    });

    active.announceOnShow = !hadPriorState;
    if (active.presented) await this.present(active);
    else {
      for (const key of [...active.polls.keys()]) await this.closePoll(active, key);
      this.logger.info("form.queued", { formID: form.id, sessionID: form.sessionID, threadId: route.threadId });
    }
  }

  private async present(active: ActiveForm): Promise<void> {
    if (active.settled) return;
    if (active.announceOnShow) {
      const prefix = active.originLabel ? t("form.child", active.originLabel) : "❓ OpenCode";
      await this.safeSend(active.chatId, active.threadId, t("form.asked", prefix, this.formTitle(active.form)));
      active.announceOnShow = false;
    }
    await this.reconcile(active);
  }

  private async promoteNext(chatId: number, threadId: number): Promise<void> {
    if (this.suppressPromotion > 0) return;
    if (this.formsForThread(chatId, threadId).some((active) => active.presented)) return;
    const next = this.formsForThread(chatId, threadId).filter((active) => !active.presented).sort((a, b) => a.seq - b.seq)[0];
    if (!next) return;
    next.presented = true;
    await this.present(next);
  }

  private async sendFieldPoll(active: ActiveForm, field: FormField, plan: Extract<FieldPlan, { kind: "poll" }>): Promise<boolean> {
    const descriptionParts: string[] = [];
    if (field.description?.trim()) descriptionParts.push(field.description.trim());
    if (plan.mode === "multi") descriptionParts.push(t("form.multiHint"));
    if (field.required === false) descriptionParts.push(t("form.skip"));
    if (plan.mode === "multi" && field.custom === true) descriptionParts.push(t("form.customText"));
    const question = formatPollQuestion(
      fieldTitle(field),
      descriptionParts.join("\n"),
      plan.mode === "single" && plan.valueType === "string" && plan.customHint,
    );
    try {
      const message = await this.telegram.sendPoll({
        chatId: active.chatId,
        threadId: active.threadId,
        question,
        options: plan.optionLabels.map((text) => ({ text })),
        allowsMultipleAnswers: plan.mode === "multi",
        isAnonymous: false,
      });
      const pollId = message?.poll?.id;
      if (!pollId) throw new Error(t("form.noPollId"));
      const record: FormPollRecord = {
        pollId,
        chatId: active.chatId,
        threadId: active.threadId,
        messageId: message.message_id,
        formID: active.form.id,
        sessionID: active.sessionID,
        rootSessionID: active.rootSessionID,
        fieldKey: field.key,
        mode: plan.mode,
        valueType: plan.valueType,
        optionValues: [...plan.optionValues],
        optionLabels: [...plan.optionLabels],
        createdAt: this.now(),
      };
      await this.store.saveFormPoll(record);
      active.polls.set(field.key, { record, selectedValues: [] });
      return true;
    } catch (error) {
      this.logger.warn("form.poll.send_failed", { formID: active.form.id, field: field.key, error: describeError(error) });
      await this.safeSend(active.chatId, active.threadId, t("form.pollFailed", fieldTitle(field)));
      return false;
    }
  }

  private async closePoll(active: ActiveForm, key: string): Promise<void> {
    const poll = active.polls.get(key);
    if (!poll) return;
    active.polls.delete(key);
    this.clearTimer(poll.timer);
    poll.timer = undefined;
    const record = poll.record;
    await this.safeDeletePoll(record.pollId);
    await this.safeStopPoll(record.chatId, record.messageId);
  }

  private async reconcile(active: ActiveForm): Promise<void> {
    if (active.settled || active.settling) return;
    const fields = active.form.fields;
    const byKey = new Map(fields.map((field) => [field.key, field]));

    // Fields hidden by `when` / `hidden` lose their answers and polls.
    for (const field of fields) {
      if (isFieldVisible(field, active.answers)) continue;
      delete active.answers[field.key];
      active.skipped.delete(field.key);
      active.fallbackTextFields.delete(field.key);
      if (active.awaitingTextKey === field.key) active.awaitingTextKey = undefined;
      if (active.polls.has(field.key)) await this.closePoll(active, field.key);
    }

    // Polls for fields that became resolved or invisible are closed.
    for (const key of [...active.polls.keys()]) {
      const field = byKey.get(key);
      if (!field || !isFieldVisible(field, active.answers) || this.isResolved(active, key)) {
        await this.closePoll(active, key);
      }
    }

    const pending = fields.filter((field) => isFieldVisible(field, active.answers) && !this.isResolved(active, field.key));

    // A single question-tool form can contain several fields. Present only its
    // first unresolved field; answering it triggers reconcile() and reveals the next.
    const firstPending = pending[0];
    if (firstPending) {
      let plan = this.planFor(active, firstPending);
      if (plan.kind === "poll" && !active.polls.has(firstPending.key)) {
        const sent = await this.sendFieldPoll(active, firstPending, plan);
        if (!sent) {
          active.fallbackTextFields.add(firstPending.key);
          plan = this.planFor(active, firstPending);
        }
      }
      if (plan.kind === "text") {
        if (active.awaitingTextKey !== firstPending.key) {
          active.awaitingTextKey = firstPending.key;
          active.sendingPrompt = true;
          try {
            await this.safeSend(active.chatId, active.threadId, this.buildTextPrompt(firstPending, plan));
          } finally {
            active.sendingPrompt = false;
          }
        }
      } else {
        active.awaitingTextKey = undefined;
      }
    } else {
      active.awaitingTextKey = undefined;
    }

    if (pending.length === 0) {
      if (!active.blocked) await this.submit(active);
    } else {
      await this.saveProgress(active);
    }
  }

  // -- poll answers ---------------------------------------------------------

  async handlePollAnswer(pollId: string, optionIds: ReadonlyArray<number>, userId: number | undefined): Promise<void> {
    if (!isUserAllowed(this.config, userId)) {
      this.logger.debug("form.poll.ignored_user", { pollId, userId });
      return;
    }
    const record = this.store.getFormPoll(pollId);
    if (!record || record.closed === true) {
      this.logger.debug("form.poll.unknown", { pollId });
      return;
    }
    if (!isChatAllowed(this.config, record.chatId)) return;

    const active = this.activeForms.get(record.formID);
    if (!active || !active.presented || active.settled || active.settling) return;
    const poll = active.polls.get(record.fieldKey);
    if (!poll || poll.record.pollId !== pollId) return;
    const field = active.form.fields.find((candidate) => candidate.key === record.fieldKey);
    if (!field) return;

    const indices = [...new Set(optionIds)]
      .filter((index) => Number.isInteger(index) && index >= 0 && index < record.optionValues.length)
      .sort((a, b) => a - b);
    if (indices.length === 0) {
      if (record.mode === "multi") {
        poll.selectedValues = [];
        this.clearTimer(poll.timer);
        poll.timer = undefined;
      }
      return;
    }

    if (record.mode === "single") {
      const raw = record.optionValues[indices[0]!]!;
      const value = pollValueFromRaw(record.valueType, raw);
      await this.closePoll(active, record.fieldKey);
      active.answers[record.fieldKey] = value;
      active.skipped.delete(record.fieldKey);
      this.touch(active);
      await this.saveProgress(active);
      await this.reconcile(active);
      return;
    }

    poll.selectedValues = indices.map((index) => record.optionValues[index]!).filter((value) => value !== undefined);
    this.clearTimer(poll.timer);
    poll.timer = undefined;
    const formID = active.form.id;
    const fieldKey = record.fieldKey;
    poll.timer = this.schedule(async () => {
      const current = this.activeForms.get(formID);
      if (!current || current.settled || current.settling) return;
      await this.commitMulti(current, fieldKey, pollId);
    }, this.config.multiSelectSubmitDelayMs);
  }

  private async commitMulti(active: ActiveForm, fieldKey: string, pollId: string): Promise<boolean> {
    if (active.settled || active.settling) return false;
    const poll = active.polls.get(fieldKey);
    if (!poll || poll.record.pollId !== pollId) return false;
    this.clearTimer(poll.timer);
    poll.timer = undefined;
    const field = active.form.fields.find((candidate) => candidate.key === fieldKey);
    if (!field) return false;
    const values = [...poll.selectedValues];
    if (values.length === 0) return false;
    const error = validateMultiSelection(field, values);
    if (error) {
      await this.safeSend(active.chatId, active.threadId, t("form.invalid", fieldTitle(field), error));
      return false;
    }
    await this.closePoll(active, fieldKey);
    active.answers[fieldKey] = values;
    active.skipped.delete(fieldKey);
    active.fallbackTextFields.delete(fieldKey);
    this.touch(active);
    await this.saveProgress(active);
    await this.reconcile(active);
    return true;
  }

  // -- free text answers ----------------------------------------------------

  async handleText(chatId: number, threadId: number, rawText: string, userId: number | undefined): Promise<boolean> {
    if (!isUserAllowed(this.config, userId)) return false;
    const text = rawText.trim();
    if (!text) return false;
    const candidates = this.formsForThread(chatId, threadId);
    if (candidates.length === 0) return false;
    const sorted = [...candidates].sort((a, b) => b.seq - a.seq);

    for (const active of sorted) {
      const key = active.awaitingTextKey;
      if (!key) continue;
      const field = active.form.fields.find((candidate) => candidate.key === key);
      if (!field || !isFieldVisible(field, active.answers) || this.isResolved(active, field.key)) {
        active.awaitingTextKey = undefined;
        continue;
      }
      const plan = this.planFor(active, field);
      if (plan.kind !== "text") {
        active.awaitingTextKey = undefined;
        continue;
      }
      const result = validateTextAnswer(field, plan.valueKind, text);
      if (!result.ok) {
        await this.safeSend(chatId, threadId, t("form.invalid", fieldTitle(field), result.error));
        return true;
      }
      active.answers[field.key] = result.value;
      active.skipped.delete(field.key);
      active.awaitingTextKey = undefined;
      this.touch(active);
      await this.saveProgress(active);
      await this.reconcile(active);
      return true;
    }

    for (const active of sorted) {
      const pendingCustomKeys = active.form.fields
        .filter(
          (field) =>
            field.custom === true &&
            (field.type === "string" || field.type === "multiselect") &&
            isFieldVisible(field, active.answers) &&
            !this.isResolved(active, field.key) &&
            active.polls.has(field.key),
        )
        .map((field) => field.key);
      if (pendingCustomKeys.length === 0) continue;
      const fieldKey = pendingCustomKeys[pendingCustomKeys.length - 1]!;
      const field = active.form.fields.find((candidate) => candidate.key === fieldKey);
      const poll = active.polls.get(fieldKey);
      if (!field || !poll) continue;

      if (field.type === "string") {
        const check = validateStringValue(field, text);
        if (!check.ok) {
          await this.safeSend(chatId, threadId, t("form.invalid", fieldTitle(field), check.error));
          return true;
        }
        await this.closePoll(active, fieldKey);
        active.answers[fieldKey] = check.value;
        active.skipped.delete(fieldKey);
        this.touch(active);
        await this.saveProgress(active);
        await this.reconcile(active);
        return true;
      }

      const values = [...poll.selectedValues];
      if (!values.includes(text)) values.push(text);
      const error = validateMultiSelection(field, values);
      if (error) {
        await this.safeSend(chatId, threadId, t("form.invalid", fieldTitle(field), error));
        return true;
      }
      await this.closePoll(active, fieldKey);
      active.answers[fieldKey] = values;
      active.skipped.delete(fieldKey);
      this.touch(active);
      await this.saveProgress(active);
      await this.reconcile(active);
      return true;
    }

    return false;
  }

  // -- commands -------------------------------------------------------------

  /** Returns false when there is no active form in the thread. */
  async handleCommand(chatId: number, threadId: number, command: string): Promise<boolean> {
    const active = this.currentFormForThread(chatId, threadId);
    if (!active) return false;
    switch (command.toLowerCase()) {
      case "cancel":
        await this.cancelActive(active, t("form.cancelReason"), true);
        return true;
      case "skip":
        await this.handleSkip(active);
        return true;
      case "done":
        await this.handleDone(active);
        return true;
      default:
        return false;
    }
  }

  private async handleSkip(active: ActiveForm): Promise<void> {
    if (active.awaitingTextKey) {
      const field = active.form.fields.find((candidate) => candidate.key === active.awaitingTextKey);
      if (field) {
        await this.trySkipField(active, field);
        return;
      }
      active.awaitingTextKey = undefined;
    }
    const pendingPollKeys = [...active.polls.keys()].filter((key) => {
      const field = active.form.fields.find((candidate) => candidate.key === key);
      return !!field && isFieldVisible(field, active.answers) && !this.isResolved(active, key);
    });
    if (pendingPollKeys.length === 0) {
      await this.safeSend(active.chatId, active.threadId, t("form.noSkip"));
      return;
    }
    if (pendingPollKeys.length > 1) {
      await this.safeSend(active.chatId, active.threadId, t("form.manyPolls"));
      return;
    }
    const field = active.form.fields.find((candidate) => candidate.key === pendingPollKeys[0]);
    if (field) await this.trySkipField(active, field);
  }

  private async trySkipField(active: ActiveForm, field: FormField): Promise<boolean> {
    if (field.required !== false) {
      await this.safeSend(active.chatId, active.threadId, t("form.cannotSkip", fieldTitle(field)));
      return false;
    }
    await this.skipField(active, field);
    await this.reconcile(active);
    return true;
  }

  private async skipField(active: ActiveForm, field: FormField): Promise<void> {
    active.skipped.add(field.key);
    const def = defaultValueFor(field);
    if (def !== undefined) active.answers[field.key] = def;
    else delete active.answers[field.key];
    if (active.awaitingTextKey === field.key) active.awaitingTextKey = undefined;
    if (active.polls.has(field.key)) await this.closePoll(active, field.key);
    this.touch(active);
    await this.saveProgress(active);
  }

  private async handleDone(active: ActiveForm): Promise<void> {
    // Force-commit multi-select polls immediately (ignore the debounce timer).
    const multiKeys = [...active.polls.keys()].filter((key) => {
      const poll = active.polls.get(key);
      return !!poll && poll.record.mode === "multi" && poll.selectedValues.length > 0;
    });
    for (const key of multiKeys) {
      const poll = active.polls.get(key);
      if (!poll) continue;
      await this.commitMulti(active, key, poll.record.pollId);
      if (active.settled || active.settling) return;
    }

    const pending = active.form.fields.filter((field) => isFieldVisible(field, active.answers) && !this.isResolved(active, field.key));
    const requiredPending = pending.filter((field) => field.required !== false);
    if (requiredPending.length > 0) {
      await this.safeSend(
        active.chatId,
        active.threadId,
        t("form.incomplete", requiredPending.map(fieldTitle).join(t("common.separator"))),
      );
      return;
    }
    for (const field of pending) await this.skipField(active, field);
    await this.reconcile(active);
  }

  // -- settling -------------------------------------------------------------

  private async settle(active: ActiveForm): Promise<void> {
    if (active.settled) return;
    active.settled = true;
    active.awaitingTextKey = undefined;
    for (const key of [...active.polls.keys()]) await this.closePoll(active, key);
    this.activeForms.delete(active.form.id);
    try {
      await this.store.deleteFormProgress(active.form.id);
    } catch (error) {
      this.logger.warn("form.progress.delete_failed", { formID: active.form.id, error: describeError(error) });
    }
    await this.promoteNext(active.chatId, active.threadId);
  }

  private async submit(active: ActiveForm): Promise<void> {
    if (active.settled || active.settling) return;
    const visible = active.form.fields.filter((field) => isFieldVisible(field, active.answers));
    const missingRequired = visible.filter((field) => field.required !== false && !(field.key in active.answers));
    if (missingRequired.length > 0) return;

    const answer: FormAnswer = {};
    for (const field of visible) {
      if (field.key in active.answers) answer[field.key] = active.answers[field.key]!;
    }

    active.settling = true;
    try {
      await this.port.replyForm(active.sessionID, active.form.id, answer);
    } catch (error) {
      active.settling = false;
      if (isAlreadySettledError(error)) {
        await this.settle(active);
        return;
      }
      this.logger.warn("form.reply.failed", { formID: active.form.id, error: describeError(error) });
      const hadAnswers = Object.keys(answer).length > 0 || active.skipped.size > 0;
      if (active.resetCount < 1 && hadAnswers) {
        active.resetCount += 1;
        for (const key of [...active.polls.keys()]) await this.closePoll(active, key);
        active.answers = {};
        active.skipped.clear();
        active.fallbackTextFields.clear();
        active.awaitingTextKey = undefined;
        active.blocked = false;
        try {
          await this.store.deleteFormProgress(active.form.id);
        } catch {
          // Ignore.
        }
        await this.safeSend(
          active.chatId,
          active.threadId,
          t("form.retry", truncateText(describeError(error), 300)),
        );
        await this.reconcile(active);
      } else {
        active.blocked = true;
        await this.safeSend(
          active.chatId,
          active.threadId,
          t("form.failed", truncateText(describeError(error), 300)),
        );
      }
      return;
    }

    await this.settle(active);
    const summary = formatAnswerSummary(answer, active.form.fields);
    await this.safeSend(active.chatId, active.threadId, t("form.submitted", this.formTitle(active.form), summary));
  }

  private async cancelActive(active: ActiveForm, message: string, notify: boolean): Promise<void> {
    if (active.settled || active.settling) return;
    active.settling = true;
    try {
      await this.port.cancelForm(active.sessionID, active.form.id, message);
    } catch (error) {
      if (!isAlreadySettledError(error)) {
        this.logger.warn("form.cancel.failed", { formID: active.form.id, error: describeError(error) });
      }
    }
    await this.settle(active);
    if (notify) await this.safeSend(active.chatId, active.threadId, t("form.cancelled", this.formTitle(active.form)));
  }

  /** Cancel all in-memory forms of a session (used before steering / retry). */
  async cancelActiveFormsForSession(sessionID: string, message: string): Promise<void> {
    await this.cancelActiveFormsForSessions([sessionID], message);
  }

  async cancelActiveFormsForSessions(sessionIDs: ReadonlyArray<string>, message: string): Promise<void> {
    const sessionSet = new Set(sessionIDs);
    const forms = [...this.activeForms.values()].filter((active) => sessionSet.has(active.sessionID) && !active.settled);
    const threads = new Map(forms.map((active) => [`${active.chatId}:${active.threadId}`, { chatId: active.chatId, threadId: active.threadId }]));
    this.suppressPromotion += 1;
    try {
      for (const active of forms) await this.cancelActive(active, message, true);
    } finally {
      this.suppressPromotion -= 1;
    }
    for (const thread of threads.values()) await this.promoteNext(thread.chatId, thread.threadId);
  }

  /** Cleanup without calling OpenCode (session deleted / plugin stopped). */
  async forgetSession(sessionID: string): Promise<void> {
    const forms = [...this.activeForms.values()].filter((active) => active.sessionID === sessionID);
    const threads = new Map(forms.map((active) => [`${active.chatId}:${active.threadId}`, { chatId: active.chatId, threadId: active.threadId }]));
    this.suppressPromotion += 1;
    try {
      for (const active of forms) await this.settle(active);
    } finally {
      this.suppressPromotion -= 1;
    }
    for (const thread of threads.values()) await this.promoteNext(thread.chatId, thread.threadId);
    for (const progress of this.store.listFormProgress()) {
      if (progress.sessionID === sessionID) {
        try {
          await this.store.deleteFormProgress(progress.formID);
        } catch {
          // Ignore.
        }
      }
    }
    for (const record of this.store.listFormPollsBySession(sessionID)) {
      await this.safeDeletePoll(record.pollId);
      await this.safeStopPoll(record.chatId, record.messageId);
    }
  }

  // -- OpenCode form events -------------------------------------------------

  async handleFormReplied(sessionID: string, formID: string, answer?: FormAnswer): Promise<void> {
    const active = this.activeForms.get(formID);
    if (!active || active.settled || active.settling || active.sessionID !== sessionID) return;
    await this.settle(active);
    const summary = answer && Object.keys(answer).length > 0 ? `\n${formatAnswerSummary(answer, active.form.fields)}` : "";
    await this.safeSend(active.chatId, active.threadId, t("form.answered", this.formTitle(active.form), summary));
  }

  async handleFormCancelled(sessionID: string, formID: string): Promise<void> {
    const active = this.activeForms.get(formID);
    if (!active || active.settled || active.settling || active.sessionID !== sessionID) return;
    await this.settle(active);
    await this.safeSend(active.chatId, active.threadId, t("form.externalCancel", this.formTitle(active.form)));
  }

  // -- hydration ------------------------------------------------------------

  /**
   * Reconcile a session's pending forms after reconnect/restart: settle forms
   * that vanished, drop orphan polls/progress, activate newly discovered forms
   * (restoring persisted progress and existing polls).
   */
  async hydrateSession(sessionID: string, forms: ReadonlyArray<FormInfo>, route: FormRoute): Promise<void> {
    const listed = new Map(forms.map((form) => [form.id, form]));

    for (const active of [...this.activeForms.values()]) {
      if (active.sessionID !== sessionID) continue;
      if (listed.has(active.form.id) || active.settled || active.settling) continue;
      await this.settle(active);
      await this.safeSend(active.chatId, active.threadId, t("form.closed", this.formTitle(active.form)));
    }

    for (const record of this.store.listFormPollsBySession(sessionID)) {
      if (listed.has(record.formID)) continue;
      await this.safeDeletePoll(record.pollId);
      await this.safeStopPoll(record.chatId, record.messageId);
    }

    for (const progress of this.store.listFormProgress()) {
      if (progress.sessionID === sessionID && !listed.has(progress.formID)) {
        try {
          await this.store.deleteFormProgress(progress.formID);
        } catch {
          // Ignore.
        }
      }
    }

    for (const form of forms) {
      if (this.activeForms.has(form.id)) continue;
      await this.activate(form, route, { hydrated: true });
    }
  }

  /** Settle active forms whose sessions are no longer active (after a successful active list). */
  async settleFormsOutsideSessions(keepSessionIDs: ReadonlySet<string>): Promise<void> {
    for (const active of [...this.activeForms.values()]) {
      if (keepSessionIDs.has(active.sessionID) || active.settled || active.settling) continue;
      await this.settle(active);
      await this.safeSend(active.chatId, active.threadId, t("form.closed", this.formTitle(active.form)));
    }
  }

  /** Stop timers and forget in-memory forms without network calls (plugin shutdown). */
  async shutdown(): Promise<void> {
    for (const timer of [...this.timers]) clearTimeout(timer);
    this.timers.clear();
    for (const active of [...this.activeForms.values()]) {
      active.settled = true;
      active.polls.clear();
    }
    this.activeForms.clear();
  }

  /** Wait until queued work and debounce timers have settled (used by tests). */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.enqueue(async () => {});
      if (this.timers.size === 0) {
        await this.enqueue(async () => {});
        if (this.timers.size === 0) return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
  }
}
