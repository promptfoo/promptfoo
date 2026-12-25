// Compatibility shim for existing source consumers. Import new code from validation/fileExtensions.
export {
  isAudioFile,
  isImageFile,
  isJavascriptFile,
  isVideoFile,
  JAVASCRIPT_EXTENSIONS,
  localFilePath,
  parseFileUrl,
  parsePromptScriptPath,
} from '../validation/fileExtensions';
