import { z } from 'zod';

export const SettingsSchema = z.strictObject({
  devRoots: z.array(z.string().max(4096)).max(50),
  addedPaths: z.array(z.string().max(4096)).max(500),
  staleDays: z.number().int().min(1).max(3650),
  summaryAutoGenerate: z.boolean(),
  firstRunCompleted: z.boolean(),
  /**
   * The user accepted DELETE_DISCLAIMER. Settings stored before this key existed lack it: the
   * settings service reads them over DEFAULT_SETTINGS, so they load with it false (never rejected,
   * which would drop their dev roots) and the user is asked once.
   */
  disclaimerAccepted: z.boolean(),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  devRoots: [],
  addedPaths: [],
  staleDays: 14,
  summaryAutoGenerate: true,
  firstRunCompleted: false,
  disclaimerAccepted: false,
};

/** settings:set accepts any subset of the settings. */
export const SettingsPatchSchema = SettingsSchema.partial();
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export const SettingsViewSchema = SettingsSchema.extend({
  suggestedRoots: z.array(z.string().max(4096)),
});
export type SettingsView = z.infer<typeof SettingsViewSchema>;
