import type { ImageSourcePropType } from 'react-native';

export function workerAvatar(photo: unknown): ImageSourcePropType {
  return typeof photo === 'string' && photo.trim() ? { uri: photo.trim() } : {};
}
