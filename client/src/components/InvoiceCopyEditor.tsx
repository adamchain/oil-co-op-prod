import { useLayoutEffect, useRef } from "react";
import {
  INVOICE_COPY_STORAGE_KEY,
  defaultInvoiceCopy,
  type InvoiceCopy,
} from "../utils/invoice";

/**
 * The renewal box as it prints. Four text slots are editable.
 * Their boxes stay at fixed sizes, so typing cannot move the heading,
 * either checkbox, or the two note lines.
 */

type SlotProps = {
  value: string;
  onChange: (next: string) => void;
  ariaLabel: string;
  className: string;
  singleLine?: boolean;
};

function plainText(el: HTMLElement): string {
  return (el.innerText || "").replace(/\u00a0/g, " ").replace(/\r/g, "").replace(/\n$/, "");
}

function placeCaretAtEnd(el: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function insertPlain(text: string) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function EditableSlot({ value, onChange, ariaLabel, className, singleLine }: SlotProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || document.activeElement === el) return;
    if (plainText(el) !== value) el.textContent = value;
  }, [value]);

  const commit = () => {
    const el = ref.current;
    if (!el) return;
    let text = plainText(el);
    if (singleLine) text = text.replace(/\n/g, " ");
    else {
      const lines = text.split("\n");
      if (lines.length > 2) text = `${lines[0]}\n${lines[1]}`;
    }
    if (plainText(el) !== text || el.childElementCount > 0) {
      el.textContent = text;
      placeCaretAtEnd(el);
    }
    if (text !== value) onChange(text);
  };

  return (
    <div
      ref={ref}
      className={className}
      contentEditable
      role="textbox"
      aria-label={ariaLabel}
      aria-multiline={singleLine ? undefined : true}
      spellCheck
      suppressContentEditableWarning
      onInput={commit}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && ["b", "i", "u"].includes(e.key.toLowerCase())) {
          e.preventDefault();
          return;
        }
        if (e.key !== "Enter") return;
        e.preventDefault();
        if (singleLine) return;
        const el = ref.current;
        if (!el || plainText(el).includes("\n")) return;
        insertPlain("\n");
        commit();
      }}
      onPaste={(e) => {
        e.preventDefault();
        const raw = e.clipboardData.getData("text/plain").replace(/\r/g, "");
        const cleaned = singleLine ? raw.replace(/\n/g, " ") : raw.split("\n").slice(0, 2).join("\n");
        insertPlain(cleaned);
        commit();
      }}
    />
  );
}

const checkboxStyle = {
  width: 13,
  height: 13,
  border: "1.5px solid #000",
  flex: "0 0 auto",
  boxSizing: "border-box" as const,
};

export default function InvoiceCopyEditor({
  season,
  copy,
  onChange,
}: {
  season: string;
  copy: InvoiceCopy;
  /** Patch is merged onto the latest copy, so editing one slot cannot wipe another. */
  onChange: (patch: Partial<InvoiceCopy>) => void;
}) {
  const set = (patch: Partial<InvoiceCopy>) => onChange(patch);

  return (
    <div className="inv-copy">
      <style>{`
        .inv-copy { width: 100%; max-width: 640px; }
        .inv-copy-box {
          border: 1.5px solid #000;
          border-radius: 16px;
          padding: 10px 20px 12px;
          background: #fff;
          color: #000;
          font-family: Arial, Helvetica, sans-serif;
          box-sizing: border-box;
          overflow: hidden;
        }
        .inv-copy-title, .inv-copy-label, .inv-copy-desc {
          outline: none;
          cursor: text;
          border-radius: 3px;
        }
        .inv-copy-title:focus, .inv-copy-label:focus, .inv-copy-desc:focus {
          background: rgba(255, 214, 102, 0.45);
        }
        .inv-copy-title {
          text-align: center;
          font-size: 16px;
          font-weight: 700;
          line-height: 22px;
          height: 22px;
          white-space: nowrap;
          overflow: hidden;
          margin-bottom: 4px;
        }
        .inv-copy-prices {
          display: flex;
          justify-content: center;
          align-items: center;
          gap: 48px;
          height: 18px;
          margin: 8px 0;
          font-size: 13px;
          font-weight: 600;
        }
        .inv-copy-price {
          display: flex;
          align-items: center;
          gap: 6px;
          min-width: 0;
          height: 18px;
          flex: 0 0 auto;
          overflow: hidden;
        }
        /* Fixed slot widths keep each checkbox where it is while the label text changes. */
        .inv-copy-price-member { width: 148px; }
        .inv-copy-price-senior { width: 196px; }
        .inv-copy-label {
          display: block;
          min-width: 0;
          flex: 1 1 auto;
          line-height: 18px;
          height: 18px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .inv-copy-desc {
          text-align: center;
          font-size: 12.5px;
          line-height: 22px;
          height: 44px;
          white-space: pre;
          overflow: hidden;
        }
        .inv-copy-hint {
          margin: 0.35rem 0 0;
          font-size: 0.72rem;
          color: var(--admin-muted, #64748b);
        }
        .inv-copy-reset {
          margin-left: 0.5rem;
          padding: 0;
          border: 0;
          background: none;
          color: inherit;
          font: inherit;
          text-decoration: underline;
          cursor: pointer;
        }
      `}</style>
      <div className="inv-copy-box">
        <EditableSlot
          className="inv-copy-title"
          ariaLabel="Invoice heading"
          singleLine
          value={copy.title}
          onChange={(title) => set({ title })}
        />
        <div className="inv-copy-prices">
          <div className="inv-copy-price inv-copy-price-member">
            <span style={checkboxStyle} aria-hidden />
            <EditableSlot
              className="inv-copy-label"
              ariaLabel="Member checkbox label"
              singleLine
              value={copy.memberLabel}
              onChange={(memberLabel) => set({ memberLabel })}
            />
          </div>
          <div className="inv-copy-price inv-copy-price-senior">
            <span style={checkboxStyle} aria-hidden />
            <EditableSlot
              className="inv-copy-label"
              ariaLabel="Senior citizen checkbox label"
              singleLine
              value={copy.seniorLabel}
              onChange={(seniorLabel) => set({ seniorLabel })}
            />
          </div>
        </div>
        <EditableSlot
          className="inv-copy-desc"
          ariaLabel="Invoice note under the checkboxes"
          value={copy.description}
          onChange={(description) => set({ description })}
        />
      </div>
      <p className="inv-copy-hint">
        Click the heading, either price, or the note to change the wording. Those four spots stay put on the printed invoice.
        <button
          type="button"
          className="inv-copy-reset"
          onClick={() => {
            onChange(defaultInvoiceCopy(season));
            try {
              localStorage.removeItem(INVOICE_COPY_STORAGE_KEY);
            } catch {
              /* ignore */
            }
          }}
        >
          Reset wording
        </button>
      </p>
    </div>
  );
}
