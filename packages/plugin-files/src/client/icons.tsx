/** 文件面板用的小图标：内联 SVG，颜色跟随 currentColor（不引入图标库）。 */
import React, { type ReactNode } from "react";

interface IconProps {
  readonly size?: number;
}

const svg = (size: number, children: ReactNode): ReactNode => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

export function IconFolder({ size = 14 }: IconProps): ReactNode {
  return svg(size, <path d="M1.8 3.6h4l1.2 1.6h6.2v7.2H1.8z" />);
}

export function IconFile({ size = 14 }: IconProps): ReactNode {
  return svg(
    size,
    <>
      <path d="M3.5 1.8h5.2l3.8 3.8v8.6H3.5z" />
      <path d="M8.7 1.8v3.8H12.5" />
    </>,
  );
}

export function IconImage({ size = 14 }: IconProps): ReactNode {
  return svg(
    size,
    <>
      <rect x="2" y="2.6" width="12" height="10.8" rx="1.4" />
      <circle cx="6" cy="6.6" r="1.1" />
      <path d="M3.2 11.6l3-3 2.4 2.4 1.8-1.8 2.4 2.4" />
    </>,
  );
}

/** 符号链接标记：一个指向右上角的小箭头。 */
export function IconLink({ size = 10 }: IconProps): ReactNode {
  return svg(
    size,
    <>
      <path d="M6 10L13 3" />
      <path d="M8.5 2.5H13.5V7.5" />
    </>,
  );
}
