// Compatibility shim for existing source consumers. Import new code from validation/fileExtensions.
export {
  getExtensionReferenceError,
  isAudioFile,
  isImageFile,
  isJavascriptFile,
  isVideoFile,
  JAVASCRIPT_EXTENSIONS,
} from '../validation/fileExtensions';
