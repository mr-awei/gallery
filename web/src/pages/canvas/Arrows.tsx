/**
 * 连线图层：已有连线 + 连线模式的预览线 / 吸附点。
 *
 * 单独成文件是因为这段几乎全是 SVG 几何计算，和画布其余交互无关；
 * 几何函数放在 geometry.ts，画布组件只负责灌数据和接回调。
 */
import type { CanvasArrow } from '../../lib/canvas-board';
import { curveOf, edgeOf, type SnapAnchor } from './geometry';

export default function Arrows({
  arrows,
  zoom,
  arrowSel,
  arrowMode,
  arrowFrom,
  arrowCursor,
  snapHint,
  arrowStyle,
  onSelect,
  onDelete,
}: {
  arrows: CanvasArrow[];
  zoom: number;
  arrowSel: string | null;
  arrowMode: boolean;
  arrowFrom: { x: number; y: number; rect: { x: number; y: number; w: number; h: number } | null; fixed: boolean } | null;
  arrowCursor: { x: number; y: number } | null;
  snapHint: SnapAnchor | null;
  arrowStyle: { color: string; width: number };
  onSelect: (arrow: CanvasArrow) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <svg className="cv-arrows" width="1" height="1" aria-hidden="true">
      {arrows.map((a) => {
        const { c1x, c1y, c2x, c2y } = curveOf(a);
        const d = `M ${a.x1} ${a.y1} C ${c1x} ${c1y} ${c2x} ${c2y} ${a.x2} ${a.y2}`;
        const ang = Math.atan2(a.y2 - c2y, a.x2 - c2x);
        const s = 8 + a.width * 1.8;
        const p1 = `${a.x2 - s * Math.cos(ang - 0.42)},${a.y2 - s * Math.sin(ang - 0.42)}`;
        const p2 = `${a.x2 - s * Math.cos(ang + 0.42)},${a.y2 - s * Math.sin(ang + 0.42)}`;
        const on = arrowSel === a.id;
        return (
          <g
            key={a.id}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(a);
            }}
            onDoubleClick={() => onDelete(a.id)}
            style={{ cursor: 'pointer' }}
          >
            <path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(16, a.width + 14)} />
            <path
              d={d}
              fill="none"
              stroke={a.color}
              strokeWidth={on ? a.width + 1.5 : a.width}
              strokeLinecap="round"
            />
            <polygon points={`${a.x2},${a.y2} ${p1} ${p2}`} fill={a.color} />
          </g>
        );
      })}

      {/* 连线预览：第一次点击后跟着指针走，第二下才真正落线 */}
      {arrowMode &&
        arrowFrom &&
        (arrowCursor || snapHint) &&
        (() => {
          const end = snapHint ? { x: snapHint.x, y: snapHint.y } : arrowCursor!;
          // 起点落在卡片里时，预览也要从朝向指针的边缘出发，和最终落线一致
          const start = arrowFrom.fixed
            ? { x: arrowFrom.x, y: arrowFrom.y }
            : arrowFrom.rect
              ? edgeOf(arrowFrom.rect, end)
              : { x: arrowFrom.x, y: arrowFrom.y };
          const preview = { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
          const { c1x, c1y, c2x, c2y } = curveOf(preview);
          const d = `M ${preview.x1} ${preview.y1} C ${c1x} ${c1y} ${c2x} ${c2y} ${preview.x2} ${preview.y2}`;
          const ang = Math.atan2(preview.y2 - c2y, preview.x2 - c2x);
          const s = 8 + arrowStyle.width * 1.8;
          const p1 = `${preview.x2 - s * Math.cos(ang - 0.42)},${preview.y2 - s * Math.sin(ang - 0.42)}`;
          const p2 = `${preview.x2 - s * Math.cos(ang + 0.42)},${preview.y2 - s * Math.sin(ang + 0.42)}`;
          return (
            <g pointerEvents="none">
              <path
                d={d}
                fill="none"
                stroke={arrowStyle.color}
                strokeWidth={arrowStyle.width}
                strokeDasharray="6 5"
                strokeLinecap="round"
                opacity={0.85}
              />
              <polygon points={`${preview.x2},${preview.y2} ${p1} ${p2}`} fill={arrowStyle.color} opacity={0.85} />
            </g>
          );
        })()}

      {/* 吸附提示：指针靠近实体的角 / 边中点时，高亮那个锚点 */}
      {arrowMode && snapHint && (
        <g pointerEvents="none">
          <circle
            cx={snapHint.x}
            cy={snapHint.y}
            r={9 / zoom}
            fill="none"
            stroke={arrowStyle.color}
            strokeWidth={2 / zoom}
            opacity={0.9}
          />
          <circle cx={snapHint.x} cy={snapHint.y} r={3.5 / zoom} fill={arrowStyle.color} />
        </g>
      )}
    </svg>
  );
}
