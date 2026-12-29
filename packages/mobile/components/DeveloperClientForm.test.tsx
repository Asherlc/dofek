/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeveloperClientForm } from "./DeveloperClientForm";

describe("DeveloperClientForm", () => {
  afterEach(cleanup);

  it("starts with one required redirect and the nutrition scope selected", () => {
    render(<DeveloperClientForm onSubmit={vi.fn()} />);

    expect(screen.getByRole("textbox", { name: "Integration name" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Redirect URI 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove redirect URI 1" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("radiogroup", { name: "Permission" })).toBeTruthy();
    const scope = screen.getByRole("radio", { name: "Log nutrition" });
    expect(scope.getAttribute("aria-checked")).toBe("true");
  });
  it("registers an activity uploader without nutrition permissions", () => {
    const onSubmit = vi.fn();
    render(<DeveloperClientForm onSubmit={onSubmit} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Integration name" }), {
      target: { value: "Run logger" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Redirect URI 1" }), {
      target: { value: "https://example.org/done" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Upload activities" }));
    fireEvent.click(screen.getByRole("button", { name: "Create integration" }));
    expect(onSubmit).toHaveBeenCalledWith({
      name: "Run logger",
      redirectUris: ["https://example.org/done"],
      scopes: ["activity:write"],
    });
  });

  it("adds and removes redirect inputs while preserving at least one", () => {
    render(<DeveloperClientForm onSubmit={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Add redirect URI" }));
    expect(screen.getByRole("textbox", { name: "Redirect URI 2" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove redirect URI 1" }));
    expect(screen.queryByRole("textbox", { name: "Redirect URI 2" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Redirect URI 1" })).toBeTruthy();
  });

  it("submits a trimmed name and canonical redirect set", () => {
    const onSubmit = vi.fn();
    render(<DeveloperClientForm onSubmit={onSubmit} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Integration name" }), {
      target: { value: "  Meal importer  " },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Redirect URI 1" }), {
      target: { value: "https://client.example" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create integration" }));

    expect(onSubmit).toHaveBeenCalledWith({
      name: "Meal importer",
      redirectUris: ["https://client.example/"],
      scopes: ["nutrition:write"],
    });
  });

  it.each([
    ["HTTP", "http://client.example/callback", "Redirect URIs must use HTTPS."],
    ["fragment", "https://client.example/callback#fragment", /fragment/],
    ["credentials", "https://user:pass@client.example/callback", /credentials/],
    ["malformed", "not a uri", /Invalid URL|valid HTTPS redirect URI/],
  ])("shows the shared validation message for a %s redirect", (_label, value, message) => {
    render(<DeveloperClientForm onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Integration name" }), {
      target: { value: "Meal importer" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Redirect URI 1" }), {
      target: { value },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create integration" }));

    expect(screen.getByText(message)).toBeTruthy();
  });

  it("shows the shared duplicate-canonical-URI message", () => {
    render(<DeveloperClientForm onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Integration name" }), {
      target: { value: "Meal importer" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Redirect URI 1" }), {
      target: { value: "https://client.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add redirect URI" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Redirect URI 2" }), {
      target: { value: "https://client.example/" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create integration" }));

    expect(screen.getByText("Redirect URIs must be unique.")).toBeTruthy();
  });
});
