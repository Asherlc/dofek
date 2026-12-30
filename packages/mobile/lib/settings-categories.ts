export type SettingsCategory =
  | "account"
  | "data-sources"
  | "models-units"
  | "privacy-export"
  | "medications"
  | "billing"
  | "advanced";

export const SETTINGS_CATEGORIES: readonly {
  id: SettingsCategory;
  label: string;
  searchText: string;
}[] = [
  {
    id: "account",
    label: "Account",
    searchText: "account linked accounts password help support",
  },
  {
    id: "data-sources",
    label: "Data Sources",
    searchText: "data sources providers Zepp integrations Bluetooth devices WHOOP heart rate",
  },
  {
    id: "models-units",
    label: "Models & Units",
    searchText: "models units goal weight algorithm personalization cycling FTP threshold power",
  },
  {
    id: "privacy-export",
    label: "Privacy/Export",
    searchText: "privacy export data export download delete danger zone",
  },
  {
    id: "medications",
    label: "Medications",
    searchText: "medications medication doses",
  },
  {
    id: "billing",
    label: "Billing",
    searchText: "billing subscription access checkout",
  },
  {
    id: "advanced",
    label: "Advanced",
    searchText:
      "advanced connected apps upload activities dashboard layout developer integrations OAuth callback API MCP Claude ChatGPT Cursor VS Code Codex Gemini Windsurf",
  },
];

function isSettingsCategory(value: unknown): value is SettingsCategory {
  return SETTINGS_CATEGORIES.some((category) => category.id === value);
}

const LEGACY_SETTINGS_CATEGORY_MAP: Readonly<Record<string, SettingsCategory>> = {
  connections: "data-sources",
  general: "models-units",
  health: "models-units",
};

export function normalizeSettingsCategory(value: unknown): SettingsCategory | undefined {
  if (isSettingsCategory(value)) return value;
  return typeof value === "string" ? LEGACY_SETTINGS_CATEGORY_MAP[value] : undefined;
}
