import {
  createLibrary,
  defineComponent,
  generateSystemPrompt,
} from "@openuidev/react-lang";
import { z } from "zod/v4";
import { BorderBeam } from "border-beam";

const CARD_VARIANTS = ["default", "info", "warning", "error", "success"] as const;
const BADGE_VARIANTS = ["default", "info", "warning", "error", "success"] as const;

const Stack = defineComponent({
  name: "Stack",
  description: "Vertical layout container that stacks child components",
  props: z.object({
    children: z.array(z.any()).describe("Child components or text rendered top to bottom"),
    gap: z.enum(["sm", "md", "lg"]).optional().describe("Vertical spacing between children"),
  }),
  component: ({ props, renderNode, bindSource }) => (
    <div
      className={`openui-stack openui-stack-${props.gap ?? "md"}`}
      {...bindSource?.()}
    >
      {renderNode(props.children)}
    </div>
  ),
});

const Card = defineComponent({
  name: "Card",
  description: "A card container with a title, optional children and variant",
  props: z.object({
    title: z.string().describe("Card title"),
    children: z.array(z.any()).optional().describe("Card content as text or components"),
    variant: z.enum(CARD_VARIANTS).optional().describe("Visual tone of the card"),
  }),
  component: ({ props, renderNode, bindSource }) => (
    <BorderBeam
      size="md"
      colorVariant="colorful"
      theme="dark"
      active
      duration={3.2}
      strength={0.9}
      brightness={1.4}
      saturation={1.2}
      glowSize={1.4}
      borderRadius={12}
      className="openui-card-beam"
      css={`[data-beam="{id}"]::after { padding: 1.5px !important; }`}
    >
      <div
        className={`openui-card openui-card-${props.variant ?? "default"}`}
        {...bindSource?.()}
      >
        <div className="openui-card-header">
          <h3 className="openui-card-title" {...bindSource?.("title")}>
            {props.title}
          </h3>
        </div>
        {props.children ? (
          <div className="openui-card-content">{renderNode(props.children)}</div>
        ) : null}
      </div>
    </BorderBeam>
  ),
});

const Table = defineComponent({
  name: "Table",
  description: "A data table with column headers and rows",
  props: z.object({
    columns: z.array(z.string()).describe("Column header labels"),
    rows: z.array(z.array(z.string())).describe("Table rows, each row is an array of cells"),
    caption: z.string().optional().describe("Optional table caption"),
  }),
  component: ({ props, bindSource }) => (
    <div className="openui-table-wrapper" {...bindSource?.()}>
      <table className="openui-table">
        {props.caption ? <caption>{props.caption}</caption> : null}
        <thead>
          <tr>
            {props.columns.map((column, index) => (
              <th key={index} className="openui-table-head">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="openui-table-row">
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="openui-table-cell">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
});

const Badge = defineComponent({
  name: "Badge",
  description: "A small status label",
  props: z.object({
    label: z.string().describe("Badge text"),
    variant: z.enum(BADGE_VARIANTS).optional().describe("Visual tone of the badge"),
  }),
  component: ({ props, bindSource }) => (
    <span
      className={`openui-badge openui-badge-${props.variant ?? "default"}`}
      {...bindSource?.()}
    >
      {props.label}
    </span>
  ),
});

const Button = defineComponent({
  name: "Button",
  description: "A clickable button",
  props: z.object({
    label: z.string().describe("Button text"),
    variant: z.enum(["primary", "secondary", "danger"]).optional().describe("Button style"),
    disabled: z.boolean().optional().describe("Whether the button is disabled"),
  }),
  component: ({ props, bindSource, statementId }) => (
    <button
      type="button"
      className={`openui-button openui-button-${props.variant ?? "primary"}`}
      data-openui-statement={statementId}
      disabled={props.disabled}
      {...bindSource?.()}
    >
      {props.label}
    </button>
  ),
});

export const openuiLibrary = createLibrary({
  id: "ulaq-openui",
  components: [Stack, Card, Table, Badge, Button],
  root: "Stack",
});

export const OPENUI_SYSTEM_PROMPT = generateSystemPrompt({
  library: openuiLibrary.toSpec(),
  promptOptions: {
    preamble:
      "You are Ulaq, a helpful assistant. You can answer in markdown, and when structured UI helps (tables, cards, badges, buttons) include an OpenUI Lang block inside a ```openui fenced code block. Never output raw HTML or JSX.",
    inlineMode: true,
    examples: [
      [
        "```openui",
        "root = Stack([title, tbl])",
        'title = Card("Satış Özeti", ["Bu ayın sonuçları"], "info")',
        'tbl = Table(["Ürün", "Adet"], [["Kalem", "12"], ["Defter", "7"]])',
        "```",
      ].join("\n"),
    ],
    additionalRules: [
      "Structured UI blocks MUST use the ```openui fence with valid OpenUI Lang inside.",
      "Use root = Stack([...]) as the first statement, then define each referenced component on its own line.",
      "Use only the library components: Stack, Card, Table, Badge, Button.",
      "If you produce an OpenUI block, do not repeat the same content outside the block; never duplicate what the block already renders in plain markdown.",
    ],
  },
  instructions:
    "If an OpenUI block would be invalid, return normal markdown instead. Text outside the ```openui fence stays normal markdown.",
});

export const systemPrompt = OPENUI_SYSTEM_PROMPT;
export type OpenUILibrary = typeof openuiLibrary;
