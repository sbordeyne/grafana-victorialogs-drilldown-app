// Maps VictoriaLogs field names to the Loki-style label names the UI understands, and back.
// Loki label names only allow [a-zA-Z0-9_], so `service.name` is shown as `service_name`.

export const UI_LEVEL_FIELD = 'detected_level';
export const UI_SERVICE_FIELD = 'service_name';

export const DEFAULT_LEVEL_CANDIDATES = ['level', 'detected_level', 'severity', 'log.level', 'severity_text', 'lvl'];
export const DEFAULT_SERVICE_CANDIDATES = ['service_name', 'service.name', 'app', 'application', 'job', 'container'];

// VictoriaLogs internal fields which are never exposed as labels or fields
export const VL_INTERNAL_FIELDS = new Set(['_msg', '_time', '_stream', '_stream_id']);

export function sanitizeLabelName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_]/g, '_');
  return /^[0-9]/.test(sanitized) ? `_${sanitized}` : sanitized;
}

export interface FieldMapperOptions {
  levelField?: string;
  serviceField?: string;
}

export class FieldNameMapper {
  private uiToVl = new Map<string, string>();
  private vlToUi = new Map<string, string>();
  readonly streamFields = new Set<string>();
  readonly knownFields = new Set<string>();
  private levelField?: string;
  private serviceField?: string;

  constructor(private options: FieldMapperOptions = {}) {
    this.levelField = options.levelField || undefined;
    this.serviceField = options.serviceField || undefined;
    this.rebuildAliases();
  }

  get level() {
    return this.levelField ?? 'level';
  }

  get service() {
    return this.serviceField ?? UI_SERVICE_FIELD;
  }

  /** Registers field names seen in VictoriaLogs; picks the level and service fields if not configured. */
  register(fields: string[], streamFields: string[] = []) {
    fields.forEach((f) => this.knownFields.add(f));
    streamFields.forEach((f) => {
      this.knownFields.add(f);
      this.streamFields.add(f);
    });
    if (!this.options.levelField) {
      this.levelField = DEFAULT_LEVEL_CANDIDATES.find((c) => this.knownFields.has(c)) ?? this.levelField;
    }
    if (!this.options.serviceField) {
      // the service field must be a stream field: the landing page lists its values from the stream index
      this.serviceField =
        DEFAULT_SERVICE_CANDIDATES.find((c) => this.streamFields.has(c)) ??
        DEFAULT_SERVICE_CANDIDATES.find((c) => this.knownFields.has(c)) ??
        this.serviceField;
    }
    this.rebuildAliases();
  }

  private rebuildAliases() {
    this.uiToVl.clear();
    this.vlToUi.clear();
    // exact names win over sanitized ones on collision
    const names = [...this.knownFields].sort(
      (a, b) => Number(sanitizeLabelName(a) !== a) - Number(sanitizeLabelName(b) !== b)
    );
    names.forEach((vl) => {
      const ui = sanitizeLabelName(vl);
      if (!this.uiToVl.has(ui)) {
        this.uiToVl.set(ui, vl);
        this.vlToUi.set(vl, ui);
      }
    });
    if (this.levelField) {
      this.setAlias(UI_LEVEL_FIELD, this.levelField);
    }
    if (this.serviceField) {
      this.setAlias(UI_SERVICE_FIELD, this.serviceField);
    }
  }

  private setAlias(ui: string, vl: string) {
    const previousUi = this.vlToUi.get(vl);
    if (previousUi && previousUi !== ui) {
      this.uiToVl.delete(previousUi);
    }
    this.uiToVl.set(ui, vl);
    this.vlToUi.set(vl, ui);
  }

  toVL(ui: string): string {
    return this.uiToVl.get(ui) ?? ui;
  }

  toUI(vl: string): string {
    return this.vlToUi.get(vl) ?? sanitizeLabelName(vl);
  }

  isStreamField(vl: string): boolean {
    return this.streamFields.has(vl);
  }

  /** True once stream fields are known, so selector matchers can be checked against them. */
  hasStreamInfo(): boolean {
    return this.streamFields.size > 0;
  }
}
