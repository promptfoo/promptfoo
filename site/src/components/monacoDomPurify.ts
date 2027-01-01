import createDOMPurify from 'dompurify';

// Monaco clears all hooks after each render. Keep other consumers' hooks isolated.
export default createDOMPurify();
