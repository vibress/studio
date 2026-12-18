/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioMediaFloatingToolbar } from "../StudioMediaFloatingToolbar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Direction = "ltr" | "rtl";

const roots = new Set<Root>();
const hosts = new Set<HTMLDivElement>();

async function mountToolbar({
  direction = "ltr",
  withPrecedingMedia = false,
  groupLabel = "Image controls",
}: {
  direction?: Direction;
  withPrecedingMedia?: boolean;
  groupLabel?: string;
} = {}) {
  const host = document.createElement("div");
  host.setAttribute("contenteditable", "true");
  host.setAttribute("role", "textbox");
  host.dir = direction;
  const selectionSource = document.createElement("p");
  selectionSource.textContent = "Selected media caption";
  const precedingImage = withPrecedingMedia ? document.createElement("img") : null;
  const precedingVideo = withPrecedingMedia ? document.createElement("video") : null;
  const figure = document.createElement("figure");
  figure.style.direction = direction;
  host.appendChild(selectionSource);
  if (precedingImage) host.appendChild(precedingImage);
  if (precedingVideo) host.appendChild(precedingVideo);
  host.appendChild(figure);
  document.body.appendChild(host);
  hosts.add(host);

  const root = createRoot(figure);
  roots.add(root);
  let bounds = {
    top: 40,
    left: 20,
    right: 300,
    bottom: 160,
    width: 280,
    height: 120,
    x: 20,
    y: 40,
  };
  vi.spyOn(figure, "getBoundingClientRect").mockImplementation(() => ({
    ...bounds,
    toJSON: () => ({}),
  }));

  const toolbarProps = {
    portal: true,
    groupLabel,
    onChange: vi.fn(),
    metadataContent: (
      <button type="button" aria-label="Save metadata">
        Save
      </button>
    ),
  };
  await act(async () => {
    root.render(<StudioMediaFloatingToolbar {...toolbarProps} />);
  });

  const toolbar = figure.querySelector<HTMLDivElement>(
    '[data-studio-toolbar="true"]',
  );
  if (!toolbar) throw new Error("Expected the media toolbar to render");

  return {
    figure,
    host,
    root,
    selectionSource,
    toolbar,
    precedingImage,
    precedingVideo,
    setBounds: (value: Partial<typeof bounds>) => {
      bounds = { ...bounds, ...value };
    },
  };
}

async function unmount(root: Root) {
  await act(async () => root.unmount());
  roots.delete(root);
}

afterEach(async () => {
  for (const root of roots) {
    await act(async () => root.unmount());
  }
  roots.clear();
  for (const host of hosts) host.remove();
  hosts.clear();
  vi.restoreAllMocks();
});

describe("StudioMediaFloatingToolbar portal", () => {
  it("preserves editor selection and restores trigger focus after Escape", async () => {
    const { host, selectionSource, toolbar } = await mountToolbar();
    const trigger = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit alt text and caption"]',
    );
    expect(toolbar.getAttribute("role")).toBe("group");
    expect(toolbar.getAttribute("aria-label")).toBe("Image controls");
    expect(trigger).not.toBeNull();

    trigger?.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(selectionSource);
    selection?.removeAllRanges();
    selection?.addRange(range);

    const editorKeyDown = vi.fn();
    host.addEventListener("keydown", editorKeyDown);
    trigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await act(async () => trigger?.click());

    const dialog = toolbar.querySelector<HTMLElement>('[role="dialog"]');
    const save = dialog?.querySelector<HTMLButtonElement>(
      '[aria-label="Save metadata"]',
    );
    expect(dialog?.getAttribute("aria-labelledby")).toBe(trigger?.id);
    expect(trigger?.getAttribute("aria-controls")).toBe(dialog?.id);
    expect(document.activeElement).toBe(save);
    expect(window.getSelection()?.anchorNode).toBe(selectionSource);

    save?.focus();
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => save?.dispatchEvent(escape));

    expect(escape.defaultPrevented).toBe(true);
    expect(editorKeyDown).not.toHaveBeenCalled();
    expect(toolbar.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(window.getSelection()?.anchorNode).toBe(selectionSource);
    expect(window.getSelection()?.focusNode).toBe(selectionSource);
    host.removeEventListener("keydown", editorKeyDown);
  });

  it("restores a backward selection in an editor caption", async () => {
    const { figure, toolbar } = await mountToolbar();
    const caption = document.createElement("div");
    caption.contentEditable = "true";
    caption.textContent = "Arabic العربية";
    figure.prepend(caption);
    const text = caption.firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(text, 10, text, 2);
    const trigger = toolbar.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    await act(async () => trigger.click());
    const dialog = toolbar.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(selection.anchorNode).toBe(text);
    expect(selection.anchorOffset).toBe(10);
    expect(selection.focusNode).toBe(text);
    expect(selection.focusOffset).toBe(2);
  });

  it("does not restore a selection from another editor", async () => {
    const first = await mountToolbar();
    const second = await mountToolbar();
    const selection = window.getSelection()!;
    selection.selectAllChildren(second.selectionSource);
    const trigger = first.toolbar.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    await act(async () => trigger.click());
    selection.removeAllRanges();
    const dialog = first.toolbar.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    // Focusing a control may produce a new caret, but must not restore
    // the other editor's saved selection.
    expect(second.host.contains(selection.anchorNode)).toBe(false);
    expect(second.host.contains(selection.focusNode)).toBe(false);
  });

  it("converts viewport coordinates inside a transformed card", async () => {
    const { figure, toolbar, setBounds } = await mountToolbar({ direction: "rtl" });
    figure.style.transform = "translateX(20px)";
    await act(async () => window.dispatchEvent(new Event("scroll")));
    expect(toolbar.style.left).toBe("12px");
    expect(toolbar.style.top).toBe("12px");
    setBounds({ top: 96, y: 96, bottom: 216 });
    await act(async () => window.dispatchEvent(new Event("scroll")));
    expect(toolbar.style.top).toBe("12px");
  });

  it("isolates closed toolbar keyboard events and restores hover visibility", async () => {
    const { figure, host, toolbar } = await mountToolbar();
    const editorKeyDown = vi.fn();
    host.addEventListener("keydown", editorKeyDown);
    const trigger = toolbar.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(trigger.tabIndex).toBe(0);
    for (const key of [" ", "Enter", "Backspace"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      trigger.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(editorKeyDown).not.toHaveBeenCalled();
    expect(figure.lastElementChild).toBe(toolbar);
    await act(async () => figure.dispatchEvent(new Event("pointerenter")));
    expect(toolbar.dataset.visible).toBe("true");
    const leave = new Event("pointerleave");
    Object.defineProperty(leave, "relatedTarget", { value: toolbar });
    await act(async () => figure.dispatchEvent(leave));
    expect(toolbar.dataset.visible).toBe("true");
  });

  it("repositions on scroll and captured media load events in RTL", async () => {
    const { toolbar, setBounds, precedingImage, precedingVideo } =
      await mountToolbar({ direction: "rtl", withPrecedingMedia: true });

    expect(toolbar.dir).toBe("rtl");
    expect(toolbar.style.position).toBe("fixed");
    expect(toolbar.style.top).toBe("52px");
    expect(toolbar.style.left).toBe("32px");

    setBounds({ top: 96, y: 96, bottom: 216 });
    await act(async () => precedingImage?.dispatchEvent(new Event("load")));
    expect(toolbar.style.top).toBe("108px");

    setBounds({ top: 160, y: 160, bottom: 280 });
    await act(async () =>
      precedingVideo?.dispatchEvent(new Event("loadedmetadata")),
    );
    expect(toolbar.style.top).toBe("172px");

    setBounds({ top: 240, y: 240, bottom: 360 });
    await act(async () => window.dispatchEvent(new Event("scroll")));
    expect(toolbar.style.top).toBe("252px");
  });

  it.each(["ltr", "rtl"] as const)(
    "clamps toolbar and metadata dialog in a narrow %s viewport",
    async (direction) => {
      const originalWidth = window.innerWidth;
      const originalHeight = window.innerHeight;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 320,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: 600,
      });

      try {
        const { toolbar, setBounds } = await mountToolbar({ direction });
        vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue({
          top: 0,
          left: 0,
          right: 240,
          bottom: 44,
          width: 240,
          height: 44,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        });
        setBounds({
          top: 540,
          y: 540,
          bottom: 584,
          left: 2,
          right: 80,
          width: 78,
        });
        await act(async () => window.dispatchEvent(new Event("scroll")));

        const toolbarTop = Number.parseFloat(toolbar.style.top);
        const toolbarLeft = Number.parseFloat(toolbar.style.left);
        expect(toolbarTop).toBe(548);
        expect(toolbarLeft).toBeGreaterThanOrEqual(8);
        expect(toolbarLeft + 240).toBeLessThanOrEqual(320 - 8);

        const trigger = toolbar.querySelector<HTMLButtonElement>(
          'button[aria-label="Edit alt text and caption"]',
        );
        await act(async () => trigger?.click());
        const dialog = toolbar.querySelector<HTMLDivElement>('[role="dialog"]');
        if (!dialog) throw new Error("Expected the metadata dialog to render");
        vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue({
          top: 0,
          left: 0,
          right: 288,
          bottom: 220,
          width: 288,
          height: 220,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        });

        setBounds({ top: 500, y: 500, bottom: 544 });
        await act(async () => window.dispatchEvent(new Event("scroll")));

        const positionedToolbarTop = Number.parseFloat(toolbar.style.top);
        const positionedToolbarLeft = Number.parseFloat(toolbar.style.left);
        const dialogTop =
          positionedToolbarTop + Number.parseFloat(dialog.style.top);
        const dialogLeft =
          positionedToolbarLeft + Number.parseFloat(dialog.style.left);
        expect(positionedToolbarTop).toBe(512);
        expect(dialogTop).toBeGreaterThanOrEqual(8);
        expect(dialogTop + 220).toBeLessThanOrEqual(600 - 8);
        expect(dialogLeft).toBeGreaterThanOrEqual(8);
        expect(dialogLeft + 288).toBeLessThanOrEqual(320 - 8);
        expect(dialogTop).toBeLessThan(positionedToolbarTop);
        expect(dialog.style.maxHeight).toBe("calc(100vh - 16px)");
        expect(dialog.style.overflowY).toBe("auto");
      } finally {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: originalWidth,
        });
        Object.defineProperty(window, "innerHeight", {
          configurable: true,
          value: originalHeight,
        });
      }
    },
  );

  it("keeps multiple card portals independent and cleans up on unmount", async () => {
    const first = await mountToolbar({
      direction: "ltr",
      groupLabel: "Image controls",
    });
    const second = await mountToolbar({
      direction: "rtl",
      groupLabel: "Gallery controls",
    });
    const firstToolbar = first.toolbar;
    const secondToolbar = second.toolbar;

    expect(firstToolbar.getAttribute("role")).toBe("group");
    expect(firstToolbar.getAttribute("aria-label")).toBe("Image controls");
    expect(secondToolbar.getAttribute("role")).toBe("group");
    expect(secondToolbar.getAttribute("aria-label")).toBe("Gallery controls");
    expect(firstToolbar.parentElement).toBe(first.figure);
    expect(secondToolbar.parentElement).toBe(second.figure);
    expect(
      firstToolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit alt text and caption"]',
      )?.id,
    ).not.toBe(
      secondToolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit alt text and caption"]',
      )?.id,
    );

    second.setBounds({ top: 320, y: 320, bottom: 440 });
    await act(async () => window.dispatchEvent(new Event("scroll")));
    expect(firstToolbar.style.top).toBe("52px");
    expect(secondToolbar.style.top).toBe("332px");

    await unmount(first.root);
    expect(firstToolbar.isConnected).toBe(false);
    expect(secondToolbar.isConnected).toBe(true);
  });
});
