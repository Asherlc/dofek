// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { OnboardingPage } from "./OnboardingPage.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    activeOptions: _activeOptions,
    activeProps: _activeProps,
    children,
    search,
    to,
    ...props
  }: {
    activeOptions?: unknown;
    activeProps?: unknown;
    children: ReactNode;
    search?: { tab?: string };
    to: string;
  }) => (
    <a href={`${to}${search?.tab ? `?tab=${search.tab}` : ""}`} {...props}>
      {children}
    </a>
  ),
}));

describe("OnboardingPage", () => {
  it("renders setup actions", () => {
    render(<OnboardingPage />);

    expect(screen.getByRole("heading", { name: "Set up Dofek" })).toBeTruthy();
    expect(screen.getByText("Connect your sources")).toBeTruthy();
    expect(screen.getByText("Check your dashboard")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set up data sources" }).getAttribute("href")).toBe(
      "/settings?tab=data-sources",
    );
    expect(screen.getByRole("link", { name: "Open dashboard" }).getAttribute("href")).toBe(
      "/dashboard",
    );
    expect(screen.getByText("Get the iOS app")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open TestFlight invite" }).getAttribute("href")).toBe(
      "https://testflight.apple.com/join/FXywHr9c",
    );
  });
});
