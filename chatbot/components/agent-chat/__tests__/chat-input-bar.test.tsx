import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ChatInputBar } from "../chat-input-bar";

function renderBar(promptSuggestion: string | null) {
  render(
    <ChatInputBar
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
      onRemoveFromQueue={vi.fn()}
      isLoading={false}
      pendingQueue={[]}
      promptSuggestion={promptSuggestion}
    />,
  );
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

describe("ChatInputBar prompt suggestion", () => {
  it("shows the suggestion as the placeholder", () => {
    const input = renderBar("Run the tests");
    expect(input.placeholder).toContain("Run the tests");
  });

  it("fills an empty input with the suggestion on Tab", () => {
    const input = renderBar("Run the tests");
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("Run the tests");
  });

  it("leaves typed text alone on Tab", () => {
    const input = renderBar("Run the tests");
    fireEvent.change(input, { target: { value: "my own" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("my own");
  });

  it("keeps the default placeholder without a suggestion", () => {
    const input = renderBar(null);
    expect(input.placeholder).not.toContain("Tab");
  });
});
