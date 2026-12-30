import {
  getNewPasswordValidationError,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_REQUIREMENT_TEXT,
} from "@dofek/auth/auth";
import { formatDateMedium } from "@dofek/format/format";
import { userFacingErrorMessage } from "@dofek/format/user-facing-error";
import {
  type ClimbingGradePreference,
  resolveClimbingGradePreference,
} from "@dofek/training/climbing-grades";
import type { GhostSessionsGetResponse } from "@dofek/training/ghost-sessions";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  type TextInputProps,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import { AccountErasurePanel } from "../components/AccountErasurePanel";
import {
  BillingPurchaseLegalLinks,
  BillingPurchaseProductSummary,
  BillingSubscribeButton,
  DOFEK_PREMIUM_MONTHLY_TITLE,
} from "../components/BillingPurchaseLegalLinks";
import { ClimbingGradeSystemSettings } from "../components/ClimbingGradeSystemSettings";
import { CyclingFtpSettings } from "../components/CyclingFtpSettings";
import { DataExportSection } from "../components/DataExportSection";
import { GoalWeightSettingsSection } from "../components/GoalWeightSettingsSection";
import { McpClientSetupPanel } from "../components/McpClientSetupPanel";
import { McpConnectedAppsPanel } from "../components/McpConnectedAppsPanel";
import { MedicationDoseEventsPanel } from "../components/MedicationDoseEventsPanel";
import { PersonalizationPanel } from "../components/PersonalizationPanel";
import { ProviderLogo } from "../components/ProviderLogo";
import { getQueryErrorMessage, QueryStatePanel } from "../components/QueryStatePanel";
import { styles } from "../components/settings.styles";
import { ZeppPairingCard } from "../components/ZeppPairingCard";
import { AppStoreBillingService } from "../lib/app-store-billing";
import { useAuth } from "../lib/auth-context";
import { SettingsBillingDisplayTiming } from "../lib/settings-billing-display-timing";
import { captureDisplayWait, captureException } from "../lib/telemetry";
import { trpc } from "../lib/trpc";
import { useDisplayWait } from "../lib/useDisplayWait";
import { useRefresh } from "../lib/useRefresh";
import type { AppStoreProduct } from "../modules/app-store-billing";
import { colors } from "../theme";

type UnitSystem = "metric" | "imperial";
type AppStoreBillingAction = "manage" | "restore" | "subscribe";
type SettingsCategory =
  | "account"
  | "data-sources"
  | "models-units"
  | "privacy-export"
  | "medications"
  | "billing"
  | "advanced";

const UNIT_OPTIONS: { value: UnitSystem; label: string; description: string }[] = [
  { value: "metric", label: "Metric", description: "kg, km, °C" },
  { value: "imperial", label: "Imperial", description: "lbs, mi, °F" },
];
const SETTINGS_CATEGORIES: readonly {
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
const reportedUnitReadErrors = new WeakSet<object>();
const IOS_PASSWORD_RULES = `minlength: ${PASSWORD_MIN_LENGTH}; maxlength: ${PASSWORD_MAX_LENGTH};`;

interface SettingsPasswordInputProps {
  autoComplete: NonNullable<TextInputProps["autoComplete"]>;
  label: string;
  maxLength?: number;
  onChangeText: (value: string) => void;
  passwordRules?: string;
  value: string;
}

function SettingsPasswordInput({
  autoComplete,
  label,
  maxLength,
  onChangeText,
  passwordRules,
  value,
}: SettingsPasswordInputProps) {
  const [isVisible, setIsVisible] = useState(false);

  return (
    <View style={styles.passwordInputContainer}>
      <TextInput
        accessibilityLabel={label}
        style={styles.passwordInput}
        value={value}
        onChangeText={onChangeText}
        placeholder={label}
        placeholderTextColor={colors.textSecondary}
        secureTextEntry={!isVisible}
        autoComplete={autoComplete}
        passwordRules={passwordRules}
        maxLength={maxLength}
      />
      <TouchableOpacity
        onPress={() => setIsVisible((visible) => !visible)}
        accessibilityRole="button"
        accessibilityLabel={`${isVisible ? "Hide" : "Show"} ${label.toLowerCase()}`}
        style={styles.passwordVisibilityButton}
      >
        <Text style={styles.passwordVisibilityText}>{isVisible ? "Hide" : "Show"}</Text>
      </TouchableOpacity>
    </View>
  );
}

function isSettingsCategory(value: unknown): value is SettingsCategory {
  return SETTINGS_CATEGORIES.some((category) => category.id === value);
}

const LEGACY_SETTINGS_CATEGORY_MAP: Readonly<Record<string, SettingsCategory>> = {
  connections: "data-sources",
  general: "models-units",
  health: "models-units",
};

function normalizeSettingsCategory(value: unknown): SettingsCategory | undefined {
  if (isSettingsCategory(value)) return value;
  return typeof value === "string" ? LEGACY_SETTINGS_CATEGORY_MAP[value] : undefined;
}

function formatDateRangeForRecentWeek(startDate: string, endDateExclusive: string): string {
  const endInclusive = new Date(`${endDateExclusive}T12:00:00.000Z`);
  endInclusive.setUTCDate(endInclusive.getUTCDate() - 1);
  const startValue = formatDateMedium(startDate);
  const endValue = formatDateMedium(endInclusive);

  return `${startValue} to ${endValue}`;
}

export default function SettingsScreen() {
  const auth = useAuth();
  const router = useRouter();
  const searchParams = useLocalSearchParams<{
    tab?: string;
    section?: string;
    date?: string;
  }>();
  const sectionDate =
    searchParams.section === "cycling-ftp" && typeof searchParams.date === "string"
      ? searchParams.date
      : undefined;
  const normalizedRequestedCategory =
    normalizeSettingsCategory(searchParams.tab) ??
    (searchParams.section === "cycling-ftp" ? "models-units" : null);
  const requestedCategory: SettingsCategory = normalizedRequestedCategory ?? "account";
  const [categorySearch, setCategorySearch] = useState("");
  const normalizedCategorySearch = categorySearch.trim().toLowerCase();
  const visibleCategories = SETTINGS_CATEGORIES.filter(
    (category) =>
      normalizedCategorySearch.length === 0 ||
      `${category.label} ${category.searchText}`.toLowerCase().includes(normalizedCategorySearch),
  );
  const [selectedCategory, setSelectedCategory] = useState<SettingsCategory>(requestedCategory);
  useEffect(() => {
    setSelectedCategory(requestedCategory);
  }, [requestedCategory]);
  const activeCategory =
    visibleCategories.find((category) => category.id === selectedCategory)?.id ??
    visibleCategories[0]?.id ??
    null;
  const { width } = useWindowDimensions();
  const isWide = width >= 600;
  const trpcUtils = trpc.useUtils();
  const queryClient = useQueryClient();
  // ── Data Sources ──
  const providers = trpc.sync.providers.useQuery();

  // ── Password ──
  const passwordStatus = trpc.auth.passwordCredentialStatus.useQuery();
  const setPasswordMutation = trpc.auth.setPassword.useMutation({
    onSuccess: async () => {
      if (passwordStatus.data?.hasPassword) {
        Alert.alert("Password Updated", "Please sign in again.", [
          { text: "OK", onPress: () => void auth.logout() },
        ]);
        return;
      }
      await trpcUtils.auth.passwordCredentialStatus.invalidate();
      Alert.alert("Password Updated", "Your password has been saved.");
    },
    onError: (error) => Alert.alert("Error", userFacingErrorMessage(error)),
  });
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordFormError, setPasswordFormError] = useState<string | null>(null);

  // ── Unit System ──
  const unitSetting = trpc.settings.get.useQuery({ key: "unitSystem" });
  const climbingGradeSetting = trpc.settings.get.useQuery({ key: "climbingGradeSystems" });
  const ghostLabelsSetting = trpc.settings.get.useQuery(
    { key: "ghostMapLabels" },
    {
      enabled: activeCategory === "privacy-export",
      meta: { persist: false },
      staleTime: 0,
      refetchOnMount: "always",
    },
  );
  const setSettingMutation = trpc.settings.set.useMutation();
  const lastUnitReadError = useRef<unknown>(null);
  const billingDisplayTiming = useMemo(
    () => new SettingsBillingDisplayTiming(captureDisplayWait),
    [],
  );
  const billingStatus = trpc.billing.status.useQuery(undefined, {
    trpc: {
      context: {
        settingsBillingTiming: activeCategory === "billing" ? billingDisplayTiming : undefined,
      },
    },
  });
  useDisplayWait(
    "settings-billing",
    activeCategory === "billing" ? billingStatus : undefined,
    !billingStatus.isLoading,
    undefined,
    billingDisplayTiming,
  );
  const medicationDoseEvents = trpc.medicationDoseEvents.list.useQuery({ limit: 50 });
  const appStoreBillingService = useMemo(
    () =>
      new AppStoreBillingService({
        queryClient: {
          invalidateQueries: () => trpcUtils.billing.status.invalidate(),
        },
        trpcClient: trpcUtils.client,
      }),
    [trpcUtils],
  );
  const [appStoreBillingAction, setAppStoreBillingAction] = useState<AppStoreBillingAction | null>(
    null,
  );
  const [appStoreBillingError, setAppStoreBillingError] = useState<string | null>(null);
  const [appStoreBillingMessage, setAppStoreBillingMessage] = useState<string | null>(null);
  const [appStoreProduct, setAppStoreProduct] = useState<AppStoreProduct | null | undefined>(
    undefined,
  );

  const currentUnitSystem: UnitSystem =
    unitSetting.data?.value === "imperial" ? "imperial" : "metric";
  const climbingGradePreference =
    climbingGradeSetting.data === undefined
      ? null
      : resolveClimbingGradePreference(climbingGradeSetting.data?.value);

  function beginAppStoreBillingAction(action: AppStoreBillingAction): void {
    setAppStoreBillingAction(action);
    setAppStoreBillingError(null);
    setAppStoreBillingMessage(null);
  }

  function completeAppStoreBillingAction(message?: string): void {
    setAppStoreBillingAction(null);
    setAppStoreBillingMessage(message ?? null);
  }

  function failAppStoreBillingAction(error: unknown): void {
    setAppStoreBillingAction(null);
    setAppStoreBillingError(
      userFacingErrorMessage(error, "App Store billing could not be completed."),
    );
  }

  function subscribeWithAppStore(): void {
    beginAppStoreBillingAction("subscribe");
    void appStoreBillingService.subscribe().then((result) => {
      completeAppStoreBillingAction(
        result.outcome === "pending" ? "Your purchase is pending approval." : undefined,
      );
    }, failAppStoreBillingAction);
  }

  function restoreAppStorePurchases(): void {
    beginAppStoreBillingAction("restore");
    void appStoreBillingService.restore().then((restoredCount) => {
      completeAppStoreBillingAction(
        restoredCount === 0
          ? "No active purchases were found."
          : `${restoredCount} purchase${restoredCount === 1 ? "" : "s"} restored.`,
      );
    }, failAppStoreBillingAction);
  }

  function manageAppStoreSubscription(): void {
    beginAppStoreBillingAction("manage");
    void appStoreBillingService
      .showManageSubscriptions()
      .then(() => completeAppStoreBillingAction(), failAppStoreBillingAction);
  }

  useEffect(() => {
    let active = true;
    void appStoreBillingService.loadProduct().then(
      (product) => {
        if (active) setAppStoreProduct(product);
      },
      () => {
        if (active) setAppStoreProduct(null);
      },
    );
    return () => {
      active = false;
    };
  }, [appStoreBillingService]);

  useEffect(() => {
    if (
      unitSetting.error &&
      lastUnitReadError.current !== unitSetting.error &&
      !reportedUnitReadErrors.has(unitSetting.error)
    ) {
      lastUnitReadError.current = unitSetting.error;
      reportedUnitReadErrors.add(unitSetting.error);
      captureException(unitSetting.error, { context: "unit-system-read" });
    }
  }, [unitSetting.error]);

  function handleUnitChange(value: UnitSystem) {
    const previousSetting = trpcUtils.settings.get.getData({ key: "unitSystem" });
    trpcUtils.settings.get.setData({ key: "unitSystem" }, { key: "unitSystem", value });
    setSettingMutation.mutate(
      { key: "unitSystem", value },
      {
        onError: (error) => {
          trpcUtils.settings.get.setData({ key: "unitSystem" }, previousSetting);
          captureException(error, { context: "unit-system-write" });
          Alert.alert("Error", userFacingErrorMessage(error));
        },
        onSettled: () => {
          void trpcUtils.settings.get.invalidate({ key: "unitSystem" });
        },
      },
    );
  }

  function handleClimbingGradeChange(next: ClimbingGradePreference) {
    const key = "climbingGradeSystems" as const;
    const previousSetting = trpcUtils.settings.get.getData({ key });
    trpcUtils.settings.get.setData({ key }, { key, value: next });
    setSettingMutation.mutate(
      { key, value: next },
      {
        onError: (error) => {
          trpcUtils.settings.get.setData({ key }, previousSetting);
          captureException(error, { context: "climbing-grade-systems-write" });
          Alert.alert("Error", userFacingErrorMessage(error));
        },
        onSettled: () => {
          void trpcUtils.settings.get.invalidate({ key });
        },
      },
    );
  }

  function handleGhostLabelsChange(value: boolean) {
    const key = "ghostMapLabels" as const;
    const previous = trpcUtils.settings.get.getData({ key });
    if (!value) {
      trpcUtils.settings.get.setData({ key }, { key, value });
      void trpcUtils.ghostSessions.get.cancel();
      queryClient.setQueriesData<GhostSessionsGetResponse>(
        { queryKey: getQueryKey(trpc.ghostSessions.get) },
        (detail) =>
          detail && {
            ...detail,
            nameStatus: "disabled",
            mapCoverage: undefined,
            sections: detail.sections.filter((section) => !("name" in section)),
          },
      );
    }
    setSettingMutation.mutate(
      { key, value },
      {
        onSuccess: () => {
          trpcUtils.settings.get.setData({ key }, { key, value });
          void trpcUtils.ghostSessions.invalidate();
        },
        onError: (error) => {
          trpcUtils.settings.get.setData({ key }, previous);
          void trpcUtils.ghostSessions.invalidate();
          captureException(error, { context: "ghost-map-label-consent" });
          Alert.alert("Error", userFacingErrorMessage(error));
        },
        onSettled: () => void trpcUtils.settings.get.invalidate({ key }),
      },
    );
  }

  function handleSetPassword() {
    if (passwordStatus.data?.hasPassword && !currentPassword) {
      setPasswordFormError("Enter your current password.");
      return;
    }
    const passwordError = getNewPasswordValidationError(newPassword);
    if (passwordError) {
      setPasswordFormError(passwordError);
      return;
    }
    setPasswordFormError(null);
    if (newPassword !== confirmPassword) {
      Alert.alert("Error", "Passwords do not match");
      return;
    }
    setPasswordMutation.mutate({
      currentPassword: passwordStatus.data?.hasPassword ? currentPassword : undefined,
      newPassword,
    });
  }

  function handleLogout() {
    Alert.alert("Log Out", "Are you sure you want to log out?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Log Out",
        style: "destructive",
        onPress: () => auth.logout(),
      },
    ]);
  }

  function handleCategoryChange(category: SettingsCategory) {
    setCategorySearch("");
    setSelectedCategory(category);
    router.setParams({ tab: category, section: undefined, date: undefined });
  }

  const { refreshing, onRefresh } = useRefresh();
  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, isWide && styles.contentWide]}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={colors.textSecondary}
        />
      }
    >
      <TextInput
        accessibilityLabel="Search settings"
        value={categorySearch}
        onChangeText={setCategorySearch}
        placeholder="Search settings"
        placeholderTextColor={colors.textSecondary}
        style={styles.searchInput}
        returnKeyType="search"
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.tabsScrollView}
        contentContainerStyle={styles.tabs}
      >
        {visibleCategories.map((category) => {
          const isActive = activeCategory === category.id;
          return (
            <TouchableOpacity
              key={category.id}
              style={[styles.tab, isActive && styles.tabSelected]}
              onPress={() => handleCategoryChange(category.id)}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={category.label}
              accessibilityState={{ selected: isActive }}
              aria-selected={isActive}
            >
              <Text style={[styles.tabText, isActive && styles.tabTextSelected]}>
                {category.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>
      {visibleCategories.length === 0 ? (
        <Text style={styles.noSearchResults}>No settings categories match “{categorySearch}”.</Text>
      ) : null}

      {/* ── Data Sources ── */}
      {activeCategory === "data-sources" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Data Sources</Text>
          <View style={styles.healthTrackingCards}>
            <TouchableOpacity
              style={styles.card}
              onPress={() => router.push("/providers")}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Data Sources"
              accessibilityState={{ busy: providers.isLoading }}
            >
              <View style={styles.dataSourcesRow}>
                <View style={styles.dataSourcesInfo}>
                  {providers.isLoading ? (
                    <ActivityIndicator color={colors.accent} size="small" />
                  ) : providers.error && providers.data === undefined ? (
                    <QueryStatePanel
                      variant="error"
                      title="Could not load data sources"
                      message={getQueryErrorMessage(providers.error)}
                      minHeight={96}
                    />
                  ) : (
                    <>
                      <View style={styles.providerLogos}>
                        {(providers.data ?? [])
                          .filter((provider) => provider.authorized)
                          .slice(0, 5)
                          .map((provider) => (
                            <ProviderLogo
                              key={provider.id}
                              provider={provider.id}
                              serverUrl={auth.serverUrl}
                              size={20}
                            />
                          ))}
                      </View>
                      <Text style={styles.dataSourcesCount}>
                        {(providers.data ?? []).filter((provider) => provider.authorized).length}{" "}
                        connected
                      </Text>
                    </>
                  )}
                </View>
                <Text style={styles.navigationChevron}>›</Text>
              </View>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.card}
              onPress={() => router.push("/bluetooth-devices")}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Bluetooth Devices"
            >
              <View style={styles.dataSourcesRow}>
                <Text style={styles.navigationLabel}>Bluetooth Devices</Text>
                <Text style={styles.navigationChevron}>›</Text>
              </View>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.card}
              onPress={() => router.push("/device-diagnostics")}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Device Diagnostics"
            >
              <View style={styles.dataSourcesRow}>
                <Text style={styles.navigationLabel}>Device Diagnostics</Text>
                <Text style={styles.navigationChevron}>›</Text>
              </View>
            </TouchableOpacity>
          </View>
          {providers.error && providers.data !== undefined ? (
            <QueryStatePanel
              variant="error"
              title="Could not refresh data sources"
              message={getQueryErrorMessage(providers.error)}
              minHeight={96}
            />
          ) : null}
        </View>
      ) : null}

      {activeCategory === "models-units" ? (
        <ClimbingGradeSystemSettings
          errorMessage={
            climbingGradeSetting.error
              ? userFacingErrorMessage(
                  climbingGradeSetting.error,
                  "Climbing grade settings could not be loaded. Please try again.",
                )
              : null
          }
          onChange={handleClimbingGradeChange}
          preference={climbingGradePreference}
          saving={setSettingMutation.isPending}
        />
      ) : null}

      {activeCategory === "models-units" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Cycling FTP</Text>
          <View style={styles.card}>
            <CyclingFtpSettings
              sectionDate={sectionDate}
              focusSection={searchParams.section === "cycling-ftp"}
            />
          </View>
        </View>
      ) : null}

      {/* ── Password ── */}
      {activeCategory === "account" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Password</Text>
          {passwordStatus.isLoading ? (
            <ActivityIndicator color={colors.accent} size="small" />
          ) : passwordStatus.error ? (
            <Text style={styles.passwordErrorText}>
              {userFacingErrorMessage(passwordStatus.error)}
            </Text>
          ) : (
            <View style={styles.card}>
              {passwordStatus.data?.hasPassword ? (
                <SettingsPasswordInput
                  label="Current password"
                  value={currentPassword}
                  onChangeText={(value) => {
                    setCurrentPassword(value);
                    setPasswordFormError(null);
                  }}
                  autoComplete="current-password"
                />
              ) : null}
              <SettingsPasswordInput
                label="New password"
                value={newPassword}
                onChangeText={(value) => {
                  setNewPassword(value);
                  setPasswordFormError(null);
                }}
                autoComplete="new-password"
                passwordRules={IOS_PASSWORD_RULES}
                maxLength={PASSWORD_MAX_LENGTH}
              />
              <SettingsPasswordInput
                label="Confirm password"
                value={confirmPassword}
                onChangeText={(value) => {
                  setConfirmPassword(value);
                  setPasswordFormError(null);
                }}
                autoComplete="new-password"
                passwordRules={IOS_PASSWORD_RULES}
                maxLength={PASSWORD_MAX_LENGTH}
              />
              <Text
                style={
                  passwordFormError ? styles.passwordErrorText : styles.passwordRequirementText
                }
                accessibilityLiveRegion="polite"
                accessibilityRole={passwordFormError ? "alert" : undefined}
              >
                {passwordFormError ?? PASSWORD_REQUIREMENT_TEXT}
              </Text>
              <TouchableOpacity
                style={[
                  styles.passwordButton,
                  setPasswordMutation.isPending && styles.buttonDisabled,
                ]}
                onPress={handleSetPassword}
                disabled={setPasswordMutation.isPending}
                accessibilityRole="button"
                accessibilityLabel={
                  passwordStatus.data?.hasPassword ? "Change Password" : "Set Password"
                }
                accessibilityState={{
                  busy: setPasswordMutation.isPending,
                  disabled: setPasswordMutation.isPending,
                }}
              >
                <Text style={styles.passwordButtonText}>
                  {passwordStatus.data?.hasPassword ? "Change Password" : "Set Password"}
                </Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      ) : null}

      {activeCategory === "data-sources" ? <ZeppPairingCard /> : null}

      {/* ── Units ── */}
      {activeCategory === "models-units" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Units</Text>
          {unitSetting.error && (
            <Text style={styles.unitErrorText}>{userFacingErrorMessage(unitSetting.error)}</Text>
          )}
          <View style={styles.unitRow}>
            {UNIT_OPTIONS.map((option) => {
              const isSelected = currentUnitSystem === option.value;
              return (
                <TouchableOpacity
                  key={option.value}
                  style={[styles.unitButton, isSelected && styles.unitButtonSelected]}
                  onPress={() => handleUnitChange(option.value)}
                  activeOpacity={0.7}
                  disabled={setSettingMutation.isPending}
                  accessibilityRole="button"
                  accessibilityLabel={option.label}
                  accessibilityState={{
                    busy: setSettingMutation.isPending,
                    disabled: setSettingMutation.isPending,
                    selected: isSelected,
                  }}
                >
                  <Text style={[styles.unitLabel, isSelected && styles.unitLabelSelected]}>
                    {option.label}
                  </Text>
                  <Text style={styles.unitDescription}>{option.description}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      ) : null}

      {activeCategory === "medications" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Medication Doses</Text>
          <View style={styles.card}>
            <MedicationDoseEventsPanel queryResult={medicationDoseEvents} />
          </View>
        </View>
      ) : null}

      {/* ── Billing ── */}
      {activeCategory === "billing" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Billing</Text>
          <View style={styles.card}>
            {billingStatus.isLoading ? (
              <ActivityIndicator color={colors.accent} size="small" />
            ) : billingStatus.error ? (
              <Text style={styles.billingErrorText}>
                {userFacingErrorMessage(billingStatus.error)}
              </Text>
            ) : billingStatus.data ? (
              <>
                <Text style={styles.billingStatusText}>
                  {billingStatus.data.access.kind === "limited"
                    ? `Access limited to your most recent 7 days (${formatDateRangeForRecentWeek(
                        billingStatus.data.access.startDate,
                        billingStatus.data.access.endDateExclusive,
                      )}).`
                    : "Full access is enabled for this account."}
                </Text>
                {billingStatus.data.access.kind === "full" &&
                billingStatus.data.access.reason === "stripe_subscription" &&
                billingStatus.data.stripeSubscriptionStatus ? (
                  <Text style={styles.billingDetailText}>
                    Stripe subscription status: {billingStatus.data.stripeSubscriptionStatus}
                  </Text>
                ) : null}
                {billingStatus.data.access.kind === "full" &&
                billingStatus.data.access.reason === "app_store_subscription" &&
                billingStatus.data.appStoreSubscriptionStatus ? (
                  <Text style={styles.billingDetailText}>
                    App Store subscription status: {billingStatus.data.appStoreSubscriptionStatus}
                  </Text>
                ) : null}
                {appStoreBillingError ? (
                  <Text style={styles.billingErrorText}>{appStoreBillingError}</Text>
                ) : null}
                {appStoreBillingMessage ? (
                  <Text style={styles.billingDetailText}>{appStoreBillingMessage}</Text>
                ) : null}
                {!billingStatus.data.hasFullAccess ? (
                  <BillingPurchaseProductSummary
                    productTitle={appStoreProduct?.displayName ?? DOFEK_PREMIUM_MONTHLY_TITLE}
                    productLoading={appStoreProduct === undefined}
                    priceUnavailable={
                      appStoreProduct !== undefined && !appStoreProduct?.displayPrice
                    }
                  />
                ) : null}
                <View style={styles.billingActionRow}>
                  {!billingStatus.data.hasFullAccess && (
                    <BillingSubscribeButton
                      displayPrice={appStoreProduct?.displayPrice}
                      isSubscribing={appStoreBillingAction === "subscribe"}
                      disabled={appStoreBillingAction !== null || !appStoreProduct?.displayPrice}
                      onPress={subscribeWithAppStore}
                    />
                  )}
                  <TouchableOpacity
                    style={[
                      styles.billingSecondaryButton,
                      appStoreBillingAction && styles.buttonDisabled,
                    ]}
                    onPress={restoreAppStorePurchases}
                    activeOpacity={0.7}
                    disabled={appStoreBillingAction !== null}
                    accessibilityRole="button"
                    accessibilityLabel={
                      appStoreBillingAction === "restore" ? "Restoring..." : "Restore Purchases"
                    }
                    accessibilityState={{
                      busy: appStoreBillingAction === "restore",
                      disabled: appStoreBillingAction !== null,
                    }}
                  >
                    <Text style={styles.billingButtonText}>
                      {appStoreBillingAction === "restore" ? "Restoring..." : "Restore Purchases"}
                    </Text>
                  </TouchableOpacity>
                  {billingStatus.data.canManageAppStoreSubscription && (
                    <TouchableOpacity
                      style={[
                        styles.billingSecondaryButton,
                        appStoreBillingAction && styles.buttonDisabled,
                      ]}
                      onPress={manageAppStoreSubscription}
                      activeOpacity={0.7}
                      disabled={appStoreBillingAction !== null}
                      accessibilityRole="button"
                      accessibilityLabel={
                        appStoreBillingAction === "manage"
                          ? "Opening subscriptions..."
                          : "Manage Subscription"
                      }
                      accessibilityState={{
                        busy: appStoreBillingAction === "manage",
                        disabled: appStoreBillingAction !== null,
                      }}
                    >
                      <Text style={styles.billingButtonText}>
                        {appStoreBillingAction === "manage"
                          ? "Opening subscriptions..."
                          : "Manage Subscription"}
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>
                <BillingPurchaseLegalLinks
                  privacyPolicyUrl={`${auth.serverUrl}/privacy`}
                  onError={(message) => setAppStoreBillingError(message)}
                />
              </>
            ) : null}
          </View>
        </View>
      ) : null}

      {activeCategory === "models-units" ? (
        <GoalWeightSettingsSection unitSystem={currentUnitSystem} />
      ) : null}

      {/* ── Algorithm Personalization ── */}
      {activeCategory === "models-units" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Algorithm Personalization</Text>
          <View style={styles.card}>
            <PersonalizationPanel />
          </View>
        </View>
      ) : null}

      {activeCategory === "privacy-export" ? (
        <>
          <DataExportSection serverUrl={auth.serverUrl} sessionToken={auth.sessionToken} />
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Ghost Sessions map labels</Text>
            <Text style={styles.sectionDescription}>
              Dofek sends only GPS coordinates and travel mode to Geoapify to look up road and trail
              names for eligible new workouts and older workouts you open. You can turn names off at
              any time and keep recorded route comparisons.
            </Text>
            <TouchableOpacity
              style={styles.card}
              accessibilityRole="switch"
              accessibilityLabel="Road and trail names"
              accessibilityState={{
                checked: ghostLabelsSetting.data?.value === true,
                disabled: setSettingMutation.isPending || ghostLabelsSetting.isLoading,
              }}
              disabled={setSettingMutation.isPending || ghostLabelsSetting.isLoading}
              onPress={() => handleGhostLabelsChange(ghostLabelsSetting.data?.value !== true)}
            >
              <View style={styles.dataSourcesRow}>
                <Text style={styles.navigationLabel}>Road and trail names</Text>
                <Text style={styles.navigationLabel}>
                  {ghostLabelsSetting.data?.value === true ? "On" : "Off"}
                </Text>
              </View>
            </TouchableOpacity>
            {ghostLabelsSetting.error && (
              <Text style={styles.sectionDescription}>
                {userFacingErrorMessage(ghostLabelsSetting.error)}
              </Text>
            )}
          </View>
        </>
      ) : null}

      {/* ── Support ── */}
      {activeCategory === "account" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Contact support</Text>
          <Text style={styles.sectionDescription}>We&apos;ll reply by email</Text>
          <TouchableOpacity
            style={styles.card}
            onPress={() => router.push("/support")}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Send a message"
          >
            <View style={styles.dataSourcesRow}>
              <Text style={styles.navigationLabel}>Send a message</Text>
              <Text style={styles.navigationChevron}>›</Text>
            </View>
          </TouchableOpacity>
        </View>
      ) : null}

      {activeCategory === "advanced" ? (
        <View style={styles.section}>
          <McpClientSetupPanel endpoint={`${auth.serverUrl}/api/mcp`} />
        </View>
      ) : null}

      {activeCategory === "advanced" ? (
        <View style={styles.section}>
          <McpConnectedAppsPanel />
        </View>
      ) : null}

      {activeCategory === "advanced" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Developer integrations</Text>
          <Text style={styles.sectionDescription}>
            Register and manage clients that write data through the external API
          </Text>
          <TouchableOpacity
            style={styles.card}
            onPress={() => router.push("/developer-integrations")}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Manage developer integrations"
          >
            <View style={styles.dataSourcesRow}>
              <Text style={styles.navigationLabel}>Manage developer integrations</Text>
              <Text style={styles.navigationChevron}>›</Text>
            </View>
          </TouchableOpacity>
        </View>
      ) : null}
      {/* ── Danger Zone ── */}
      {activeCategory === "privacy-export" ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Danger Zone</Text>
          <Text style={styles.sectionDescription}>
            Permanently close your account and delete Dofek-held account and health data
          </Text>
          <View style={styles.dangerCard}>
            <AccountErasurePanel />
          </View>
        </View>
      ) : null}

      {/* ── Logout ── */}
      {activeCategory === "privacy-export" ? (
        <View style={styles.section}>
          <TouchableOpacity
            style={styles.logoutButton}
            onPress={handleLogout}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Log Out"
          >
            <Text style={styles.logoutText}>Log Out</Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </ScrollView>
  );
}
