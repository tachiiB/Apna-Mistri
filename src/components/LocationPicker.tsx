import { coordinates, type Coordinates } from '@apna-mistri/job-map/coordinates';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, KeyboardAvoidingView, Modal, Pressable, TextInput, View } from 'react-native';
import * as Location from 'expo-location';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { t } from '../i18n';
import { mapsApi, type MapPlace } from '../services/customerBackend';
import { colors, createStyles, fonts, radii, scale, spacing } from '../theme';
import { AppText } from './AppText';
import { Button } from './Button';
import { FlowHeader } from './FlowHeader';
import { InteractiveMap } from './InteractiveMap';
import { MdIcon } from './MdIcon';

type Props = {
  location: string;
  onClose: () => void;
  coords?: Coordinates;
  onConfirm: (location: string, coords?: Coordinates) => void;
};

/**
 * Full-screen interactive OpenStreetMap picker for the job address.
 */
export function LocationPicker({ location, coords, onClose, onConfirm }: Props) {
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState('');
  const [pin, setPin] = useState(coords);
  const [pinAddress, setPinAddress] = useState(location);
  const revision = useRef(0);
  const [suggestions, setSuggestions] = useState<MapPlace[]>([]);
  const [locating, setLocating] = useState(false);

  const handleUseMyLocation = async () => {
    const request = ++revision.current;
    setLocating(true);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        Alert.alert(t('Location permission'), t('Please allow location access to track your current location.'));
        return;
      }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      const { latitude, longitude } = pos.coords;
      if (request === revision.current) handleMapSelect(latitude, longitude);
    } catch {
      Alert.alert(t('Location unavailable'), t('Turn on GPS/location on your phone and try again.'));
    } finally {
      setLocating(false);
    }
  };

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;
    let active = true;
    const timer = setTimeout(() => {
      mapsApi.search(trimmed).then((items) => {
        if (active) setSuggestions(items);
      }).catch(() => {});
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);

  const handleMapSelect = (lat: number, lon: number) => {
    const point = coordinates(lat, lon);
    if (!point) return;
    const request = ++revision.current;
    setQuery('');
    setSuggestions([]);
    setPin(point);
    // Keep the new pin usable even if the address lookup fails or returns out of order.
    setPinAddress(lat.toFixed(5) + ', ' + lon.toFixed(5));
    mapsApi.reverse(lat, lon).then((addr) => {
      if (addr && revision.current === request) setPinAddress(addr);
    }).catch(() => {});
  };

  const selected = query.trim() || pinAddress;

  return (
    <Modal visible animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <KeyboardAvoidingView behavior="padding" style={styles.screen}>
        <FlowHeader
          title={t('Choose location')}
          subtitle={t('Type the address or tap the map')}
          onBack={onClose}
        />
        <View style={styles.search}>
          <MdIcon name="magnify" size={19} color={colors.iconGrey} />
          <TextInput
            value={query}
            onChangeText={(value) => {
              revision.current++;
              setQuery(value);
              setSuggestions([]);
            }}
            placeholder={t('Street, area or place')}
            placeholderTextColor={colors.iconGrey}
            accessibilityLabel={t('Address of the job')}
            maxLength={120}
            maxFontSizeMultiplier={1.3}
            style={styles.input}
          />
          {query ? (
            <Pressable
              onPress={() => setQuery('')}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel={t('Clear the address')}
            >
              <MdIcon name="close-circle" size={17} color={colors.iconGrey} />
            </Pressable>
          ) : null}
        </View>

        {query.trim().length >= 2 && suggestions.length > 0 ? (
          <View style={styles.suggestions}>
            {suggestions.slice(0, 4).map((item) => (
              <Pressable
                key={`${item.latitude}-${item.longitude}`}
                onPress={() => {
                  revision.current++;
                  setQuery('');
                  setPinAddress(item.displayName);
                  setPin(coordinates(item.latitude, item.longitude));
                  setSuggestions([]);
                }}
                style={styles.suggestionRow}
              >
                <MdIcon name="map-marker-outline" size={15} color={colors.green} />
                <AppText numberOfLines={1} style={styles.suggestionText}>
                  {item.displayName}
                </AppText>
              </Pressable>
            ))}
          </View>
        ) : null}

        <View style={styles.map}>
          <InteractiveMap center={pin} onSelectCoord={handleMapSelect} />
          <Pressable
            onPress={handleUseMyLocation}
            disabled={locating}
            accessibilityRole="button"
            accessibilityLabel={t('Use my current GPS location')}
            style={styles.gpsButton}
          >
            {locating ? (
              <ActivityIndicator size="small" color={colors.green} />
            ) : (
              <>
                <MdIcon name="map-marker-check" size={18} color={colors.green} />
                <AppText weight="semibold" style={styles.gpsText}>
                  {t('My location')}
                </AppText>
              </>
            )}
          </Pressable>
        </View>

        <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, scale(12)) }]}>
          <View style={styles.selected}>
            <MdIcon name="map-marker-check" size={20} color={colors.green} />
            <View style={styles.selectedTexts}>
              <AppText style={styles.selectedLabel}>{t('Selected location')}</AppText>
              <AppText weight="semibold" style={styles.selectedValue}>
                {selected}
              </AppText>
            </View>
          </View>
          <Button
            label={t('Use this location')}
            onPress={() => onConfirm(selected, query.trim() ? undefined : pin)}
            style={styles.button}
          />
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = createStyles({
  screen: { flex: 1, backgroundColor: colors.parchment },
  search: {
    minHeight: 38,
    marginVertical: 9,
    marginHorizontal: spacing.page,
    paddingHorizontal: 11,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderWidth: 0.8,
    borderColor: colors.hairline,
    borderRadius: 12,
    backgroundColor: colors.creamEdge,
  },
  input: {
    flex: 1,
    paddingVertical: 0,
    fontFamily: fonts.regular,
    fontSize: 12,
    color: colors.text,
  },
  map: { flex: 1, overflow: 'hidden' },
  footer: { paddingTop: 10, paddingHorizontal: spacing.page, backgroundColor: colors.cream },
  selected: {
    marginBottom: 9,
    padding: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 11,
    backgroundColor: colors.mint,
  },
  selectedTexts: { flex: 1 },
  selectedLabel: { fontSize: 9.6, lineHeight: 13, color: colors.textMuted },
  selectedValue: { fontSize: 11.6, lineHeight: 15.6, color: colors.textGreen },
  button: { minHeight: 42, borderRadius: radii.pill },
  suggestions: {
    marginHorizontal: spacing.page,
    marginBottom: 6,
    borderWidth: 0.8,
    borderColor: colors.hairline,
    borderRadius: 10,
    backgroundColor: colors.cream,
  },
  suggestionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.hairline,
  },
  suggestionText: { flex: 1, fontSize: 11.5, color: colors.text },
  gpsButton: {
    position: 'absolute',
    right: 12,
    bottom: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: radii.pill,
    backgroundColor: colors.cream,
    borderWidth: 1,
    borderColor: colors.hairline,
    elevation: 3,
  },
  gpsText: { fontSize: 11.5, color: colors.textGreen },
});
