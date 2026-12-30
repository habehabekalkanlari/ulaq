import React from "react";
import type { InboxItem, InboxKind, BotProfileInfo } from "../types";
import { InboxCardsCard } from "./InboxCards";

/**
 * OpenUI bileşenleri: Card, Table, Badge, Button
 * Serbest HTML/JS yok, sadece bu bileşenler kullanılır.
 */

export interface OpenUICardProps {
  title?: string;
  subtitle?: string;
  children?: React.ReactNode;
  variant?: "default" | "info" | "warning" | "error" | "success";
  className?: string;
}

export function OpenUICard({ title, subtitle, children, variant = "default", className = "" }: OpenUICardProps) {
  const variantStyles: Record<string, string> = {
    default: "border-gray-600",
    info: "border-blue-500",
    warning: "border-yellow-500",
    error: "border-red-500",
    success: "border-green-500",
  };

  return (
    <div className={`openui-card ${variantStyles[variant] || ""} ${className}`}>
      {(title || subtitle) && (
        <div className="openui-card-header">
          {title && <h3 className="openui-card-title">{title}</h3>}
          {subtitle && <p className="openui-card-subtitle">{subtitle}</p>}
        </div>
      )}
      <div className="openui-card-content">{children}</div>
    </div>
  );
}

export interface OpenUITableProps {
  columns: Array<{ key: string; label: string }>;
  data: Record<string, any>[];
  rowKey?: string;
}

export function OpenUITable({ columns, data, rowKey = "id" }: OpenUITableProps) {
  return (
    <div className="openui-table-wrapper">
      <table className="openui-table">
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} className="openui-table-head">{col.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((row, idx) => (
            <tr key={row[rowKey] || idx} className="openui-table-row">
              {columns.map((col) => (
                <td key={col.key} className="openui-table-cell">{row[col.key]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface OpenUIBadgeProps {
  label: string;
  variant?: "default" | "info" | "warning" | "error" | "success";
}

export function OpenUIBadge({ label, variant = "default" }: OpenUIBadgeProps) {
  const variantStyles: Record<string, string> = {
    default: "bg-gray-700 text-gray-300",
    info: "bg-blue-900 text-blue-300",
    warning: "bg-yellow-900 text-yellow-300",
    error: "bg-red-900 text-red-300",
    success: "bg-green-900 text-green-300",
  };

  return (
    <span className={`openui-badge ${variantStyles[variant] || ""}`}>{label}</span>
  );
}

export interface OpenUIButtonProps {
  children: React.ReactNode;
  onClick?: () => void;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  className?: string;
}

export function OpenUIButton({ children, onClick, variant = "primary", disabled, className = "" }: OpenUIButtonProps) {
  const variantStyles: Record<string, string> = {
    primary: "bg-blue-600 hover:bg-blue-700",
    secondary: "bg-gray-700 hover:bg-gray-600",
    danger: "bg-red-600 hover:bg-red-700",
  };

  return (
    <button
      type="button"
      className={`openui-button ${variantStyles[variant]} ${disabled ? "opacity-50 cursor-not-allowed" : ""} ${className}`}
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

/** OpenUI bloğunu parse edip render eder */
export interface ParseOpenUIResult {
  kind: "openui" | "markdown";
  data?: any;
  error?: string;
}

export function parseOpenUIBlock(content: string): ParseOpenUIResult {
  const openuiRegex = /```openui\s*\n([\s\S]*?)\n```/;
  const match = content.match(openuiRegex);

  if (!match) {
    return { kind: "markdown" };
  }

  try {
    const json = match[1].trim();
    const parsed = JSON.parse(json);
    return { kind: "openui", data: parsed };
  } catch (err) {
    return { kind: "markdown", error: (err as Error).message };
  }
}

/** OpenUI bileşenlerini render eder */
export function renderOpenUIComponent(data: any, bots: BotProfileInfo[], onAction?: (action: string, payload: any) => void): JSX.Element | null {
  if (!data || typeof data !== "object") return null;

  const { component, props } = data;

  switch (component) {
    case "InboxCards": {
      const items: InboxItem[] = props?.items || [];
      return (
        <div className="openui-inbox-cards-wrapper">
          {items.map((item) => (
            <InboxCardsCard
              key={item.id}
              item={item}
              onAnswer={(id, answer: string) => onAction?.("inbox_answer", { id, answer })}
              onDismiss={(id: string) => onAction?.("inbox_dismiss", { id })}
            />
          ))}
        </div>
      );
    }

    case "OpenUICard":
      return (
        <OpenUICard
          title={props?.title}
          subtitle={props?.subtitle}
          variant={props?.variant}
          className={props?.className}
        >
          {props?.children}
        </OpenUICard>
      );

    case "OpenUITable":
      return (
        <OpenUITable
          columns={props?.columns || []}
          data={props?.data || []}
          rowKey={props?.rowKey}
        />
      );

    case "OpenUIBadge":
      return <OpenUIBadge label={props?.label} variant={props?.variant} />;

    case "OpenUIButton":
      return (
        <OpenUIButton
          onClick={() => onAction?.("button_click", { ...props })}
          variant={props?.variant}
          disabled={props?.disabled}
          className={props?.className}
        >
          {props?.children}
        </OpenUIButton>
      );

    default:
      return <div className="openui-unknown">Bilinmeyen bileşen: {component}</div>;
  }
}

export const SYSTEM_PROMPT = `Sen bir OpenUI asistanısın. Cevaplarında serbest HTML/JSX kullanma.
Sadece aşağıdaki bileşenleri kullan:

- \`\`\`openui\` bloğu içinde JSON: { "component": "OpenUICard"|"OpenUITable"|"OpenUIBadge"|"OpenUIButton"|"InboxCards", "props": {...} }
- Normal markdown metin, listeler, kod blokları

Örnek:
\`\`\`openui
{
  "component": "OpenUICard",
  "props": {
    "title": "Sonuç",
    "variant": "success",
    "children": "Görev başarıyla tamamlandı."
  }
}
\`\`\`

Buton tıklanınca aksiyon chat'e mesaj olarak gider.
InboxCards butonlarına tıklandığında \`onAction\` callback tetiklenir.
`;
