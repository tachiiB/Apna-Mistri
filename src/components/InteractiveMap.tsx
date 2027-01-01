import type { Coordinates } from '@apna-mistri/job-map/coordinates';
import React, { useCallback, useEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';

const NativeWebView = WebView as unknown as React.ComponentType<WebViewProps & { ref?: React.Ref<WebView> }>;

type Props = {
  center?: Coordinates;
  onSelectCoord: (lat: number, lon: number) => void;
};

const LEAFLET_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <style>
    html, body, #map { margin: 0; padding: 0; width: 100%; height: 100%; }
    .layer-btn {
      position: absolute; top: 10px; right: 10px; z-index: 1000;
      background: #fff; border: 1px solid #cbd5e1; border-radius: 20px;
      padding: 6px 12px; font: 600 12px sans-serif; color: #0f172a;
      box-shadow: 0 2px 6px rgba(0,0,0,0.18); cursor: pointer;
    }
  </style>
</head>
<body>
  <div id="map"></div>
  <button id="toggleLayer" class="layer-btn">Satellite</button>
  <script>
    const map = L.map('map', { zoomControl: true }).setView([31.5204, 74.3587], 16);
    const osmLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      detectRetina: true,
      attribution: '&copy; OpenStreetMap'
    });
    const satLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19,
      attribution: '&copy; Esri Satellite'
    });
    osmLayer.addTo(map);
    let isSat = false;
    document.getElementById('toggleLayer').addEventListener('click', function() {
      if (isSat) {
        map.removeLayer(satLayer);
        osmLayer.addTo(map);
        this.textContent = 'Satellite';
      } else {
        map.removeLayer(osmLayer);
        satLayer.addTo(map);
        this.textContent = 'Streets';
      }
      isSat = !isSat;
    });

    let marker = L.marker([31.5204, 74.3587]).addTo(map);

    function movePin(lat, lon, notify) {
      marker.setLatLng([lat, lon]);
      if (notify && window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ lat, lon }));
      }
    }

    map.on('click', function(e) {
      movePin(e.latlng.lat, e.latlng.lng, true);
    });

    window.setMapCenter = function(lat, lon) {
      // A tap already moved the pin. Keep the zoom and viewport in that case.
      if (marker.getLatLng().equals([lat, lon])) return;
      map.setView([lat, lon], 15, { animate: true });
      movePin(lat, lon, false);
    };
  </script>
</body>
</html>`;

export function InteractiveMap({ center, onSelectCoord }: Props) {
  const webRef = useRef<WebView>(null);

  const syncCenter = useCallback(() => {
    if (center && webRef.current) {
      webRef.current.injectJavaScript(`window.setMapCenter && window.setMapCenter(${center.latitude}, ${center.longitude}); true;`);
    }
  }, [center]);
  useEffect(syncCenter, [syncCenter]);

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const data = JSON.parse(event.nativeEvent.data) as { lat?: number; lon?: number };
      if (typeof data.lat === 'number' && typeof data.lon === 'number') {
        onSelectCoord(data.lat, data.lon);
      }
    } catch {
      // ignore malformed messages
    }
  };

  return (
    <View style={styles.container}>
      <NativeWebView
        ref={webRef}
        originWhitelist={['*']}
        source={{ html: LEAFLET_HTML }}
        onLoad={syncCenter}
        onMessage={handleMessage}
        javaScriptEnabled
        domStorageEnabled
        style={styles.webview}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  webview: { flex: 1, backgroundColor: '#e5e7eb' },
});
