import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/en";
import { FullAccess } from "./MCP";

vi.mock("../../state/hosts", () => ({ useHosts: () => ({ hosts: [] }) }));

type Input = { checked: boolean; onChange: (e: { target: { checked: boolean } }) => void };
// The checkbox inside the switch, whose props the switch wires.
const checkbox = (on: boolean, onToggle: (on: boolean) => void) => {
  const frag = FullAccess({ on, onToggle }) as ReactElement<{ children: ReactElement[] }>;
  const label = frag.props.children[0] as ReactElement<{ children: ReactElement[] }>;
  return label.props.children[0].props as Input;
};

describe("MCP full access", () => {
  it("warns while it is on, and says nothing while it is off", () => {
    const html = (on: boolean) => renderToStaticMarkup(createElement(FullAccess, { on, onToggle: () => {} }));
    expect(html(true)).toContain(en["mcp.fullAccessOn"]);
    expect(html(false)).not.toContain(en["mcp.fullAccessOn"]);
    expect(html(false)).toContain(en["mcp.fullAccess"]);
  });

  it("unticking the switch turns it off", () => {
    const onToggle = vi.fn();
    const input = checkbox(true, onToggle);
    expect(input.checked).toBe(true);
    input.onChange({ target: { checked: false } });
    expect(onToggle).toHaveBeenCalledWith(false);
  });
});
