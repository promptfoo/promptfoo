declare module 'canvas-confetti';

declare module 'swiper/css';
declare module 'swiper/css/navigation';
declare module 'swiper/css/pagination';

// Vite browser tests load the published Markdown diagrams as source strings.
declare module '*.md?raw' {
  const content: string;
  export default content;
}
