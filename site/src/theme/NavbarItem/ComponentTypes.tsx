import GitHubStars from '@site/src/components/GitHubStars';
import { ContactNavbarItem } from '@site/src/components/HostedPromptfooSetup/trigger';
import NavMenuCard from '@site/src/components/NavMenuCard';
import ComponentTypes from '@theme-original/NavbarItem/ComponentTypes';

export default {
  ...ComponentTypes,
  'custom-contact': ContactNavbarItem,
  'custom-githubStars': GitHubStars,
  'custom-navMenuCard': NavMenuCard,
};
