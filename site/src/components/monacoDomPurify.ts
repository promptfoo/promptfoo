import createDOMPurify from 'dompurify';

// Monaco clears all hooks after each render. Keep Mermaid's hooks on the default instance.
export default createDOMPurify();
