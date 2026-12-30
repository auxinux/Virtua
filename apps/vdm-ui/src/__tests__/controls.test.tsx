import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NumberInput } from "@/components/ui/NumberInput";
import { SearchSelect } from "@/components/ui/SearchSelect";
import { Modal } from "@/components/ui/Dialogs";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useSubmit } from "@/hooks/useSubmit";
import { uploadForm } from "@/pages/IsosPage";

describe("NumberInput", () => {
  function Field({ onValue }: { onValue: (n: number) => void }) {
    const [value, setValue] = useState(2);
    return <NumberInput aria-label="vCPUs" min={1} max={64} value={value} onChange={(n) => { setValue(n); onValue(n); }} />;
  }
  it("can be emptied and retyped without a digit coming back", () => {
    const onValue = vi.fn();
    render(<Field onValue={onValue} />);
    const input = screen.getByLabelText("vCPUs") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "4" } });
    expect(input.value).toBe("4");
    expect(onValue.mock.calls).toEqual([[4]]);
  });
  it("shows the value that will be sent once left empty or out of range", () => {
    render(<Field onValue={() => {}} />);
    const input = screen.getByLabelText("vCPUs") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "900" } });
    fireEvent.blur(input);
    expect(input.value).toBe("2");
  });
});

describe("SearchSelect", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ value: `v${i}`, label: `distro ${i} ${i % 2 ? "arm64" : "amd64"}` }));
  function Field({ options }: { options: typeof many }) {
    const [value, setValue] = useState("");
    return <><SearchSelect ariaLabel="Template" options={options} value={value} onChange={setValue} placeholder="Choose…" /><output>{value}</output></>;
  }
  it("has no filter field for a short list, where typing a letter goes to the entry", async () => {
    render(<Field options={many.slice(0, 5)} />);
    fireEvent.click(screen.getByRole("combobox", { name: /Template/ }));
    await screen.findByRole("listbox");
    expect(screen.queryByLabelText("Filter…")).toBeNull();
    fireEvent.keyDown(window, { key: "d" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByText("v0", { selector: "output" })).toBeTruthy();
  });
  it("searches a long list with the keyboard, and Escape closes the list but not the dialog around it", async () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose}><Field options={many} /></Modal>);
    fireEvent.click(screen.getByRole("combobox", { name: /Template/ }));
    fireEvent.keyDown(await screen.findByLabelText("Filter…"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("combobox", { name: /Template/ }));
    const search = await screen.findByLabelText("Filter…");
    fireEvent.change(search, { target: { value: "arm64 distro 21" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.getByText("v21", { selector: "output" })).toBeTruthy();
  });
});

describe("Modal", () => {
  it("closes only the dialog on top", () => {
    const outer = vi.fn(), inner = vi.fn();
    render(<><Modal open onClose={outer}>form</Modal><Modal open onClose={inner}>sure?</Modal></>);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });
  it("gives the focus back where it was", () => {
    const tree = (open: boolean) => <><button>opener</button><Modal open={open} onClose={() => {}}><input aria-label="name" /></Modal></>;
    const { rerender } = render(tree(false));
    screen.getByText("opener").focus();
    rerender(tree(true));
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    rerender(tree(false));
    expect(document.activeElement).toBe(screen.getByText("opener"));
  });
});

describe("useSubmit", () => {
  it("sends once, keeps the dialog on a refusal and closes it when accepted", async () => {
    const done = vi.fn();
    let settle: { ok: () => void; refuse: () => void };
    const action = vi.fn(() => new Promise<void>((ok, no) => { settle = { ok, refuse: () => no(new Error("name taken")) }; }));
    function Dialog() {
      const { submit, error } = useSubmit(done);
      return <><button onClick={() => void submit(action)}>Go</button>{error}</>;
    }
    render(<Dialog />);
    fireEvent.click(screen.getByText("Go"));
    fireEvent.click(screen.getByText("Go"));
    expect(action).toHaveBeenCalledTimes(1);
    settle!.refuse();
    await screen.findByText(/name taken/);
    expect(done).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Go"));
    settle!.ok();
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  });
});

describe("ErrorBoundary", () => {
  afterEach(() => vi.restoreAllMocks());
  const Broken = ({ message }: { message: string }) => { throw new Error(message); };
  it("shows the next page after a broken one", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(<ErrorBoundary resetKey="/a"><Broken message="boom" /></ErrorBoundary>);
    expect(screen.getByText("boom")).toBeTruthy();
    rerender(<ErrorBoundary resetKey="/b">fine</ErrorBoundary>);
    expect(screen.getByText("fine")).toBeTruthy();
  });
  it("asks for a reload when the files of this build are gone", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ErrorBoundary><Broken message="Failed to fetch dynamically imported module: /assets/x.js" /></ErrorBoundary>);
    expect(screen.getByText("Reload the page")).toBeTruthy();
  });
});

describe("uploadForm", () => {
  // The server reads a multipart stream in order: what follows the file comes too late.
  it("puts the file last", () => {
    const form = uploadForm({ file: new File(["x"], "a.iso"), type: "iso", storagePool: "fast" });
    expect([...form.keys()]).toEqual(["type", "storagePool", "file"]);
  });
});
