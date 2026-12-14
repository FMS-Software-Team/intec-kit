/** Reasoning-effort choices shared by Settings and per-project model config. */
export const EFFORTS = [
  { value: '', label: 'Mặc định' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
] as const;

export type Effort = (typeof EFFORTS)[number]['value'];

/**
 * Options for an effort select. A value already in YAML that is not in EFFORTS (for example
 * `xhigh`) is appended so opening and saving a dialog never silently drops it.
 */
export function effortOptions(current: string | null | undefined): { value: string; label: string }[] {
  const value = current?.trim() ?? '';
  const options: { value: string; label: string }[] = EFFORTS.map((option) => ({
    value: option.value,
    label: option.label,
  }));
  if (value && !options.some((option) => option.value === value)) {
    options.push({ value, label: value });
  }
  return options;
}
