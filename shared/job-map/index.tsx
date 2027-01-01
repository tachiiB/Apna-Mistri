import { useEffect, useRef, useState, type ComponentType, type ReactNode, type Ref } from 'react';
import { WebView, type WebViewProps } from 'react-native-webview';

import type { Coordinates } from './coordinates';

const NativeMap = WebView as unknown as ComponentType<WebViewProps & { ref?: Ref<WebView> }>;

// Keep the page and tile layer mounted. Only the two numeric marker positions change.
const source = { html: `<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body,#map{margin:0;width:100%;height:100%}</style>
<script>
  function failed(){ window.ReactNativeWebView.postMessage('failed'); }
  const timeout = setTimeout(failed, 15000);
</script>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" onerror="failed()">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" onerror="failed()"></script>
</head><body><div id="map"></div><script>
  const map = L.map('map', {zoomControl:false});
  map.attributionControl.setPrefix(false);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom:19, attribution:'&copy; OpenStreetMap contributors'
  }).on('tileload', () => clearTimeout(timeout)).on('tileerror', failed).addTo(map);
  function marker(old, point, color) {
    if (!point) { if (old) old.remove(); return null; }
    if (old) return old.setLatLng(point);
    return L.circleMarker(point, {radius:9,color:'#fff',weight:2,fillColor:color,fillOpacity:1}).addTo(map);
  }
  let site, worker;
  window.setTrip = (destination, position) => {
    site = marker(site, destination, '#b7791f');
    worker = marker(worker, position, '#1a7f4b');
    if (destination && position) {
      map.fitBounds([destination,position], {padding:[20,20], maxZoom:17, animate:false});
    } else {
      map.setView(destination || position, 15, {animate:false});
    }
  };
  window.ReactNativeWebView.postMessage('ready');
</script></body></html>` };

type Props = {
  destination?: Coordinates;
  worker?: Coordinates | null;
  children: ReactNode;
};

export function JobMap({ destination, worker, children }: Props) {
  const ref = useRef<WebView>(null);
  const [failed, setFailed] = useState(false);
  const site = destination && [destination.latitude, destination.longitude];
  const position = worker && [worker.latitude, worker.longitude];
  const update = site || position
    ? 'window.setTrip && window.setTrip(' + JSON.stringify(site ?? null) + ',' + JSON.stringify(position ?? null) + '); true;'
    : null;

  useEffect(() => {
    if (update) ref.current?.injectJavaScript(update);
  }, [update]);

  if (!update || failed) return children;
  return (
    <NativeMap
      ref={ref}
      source={source}
      applicationNameForUserAgent="ApnaMistri/1.0"
      originWhitelist={['*']}
      onShouldStartLoadWithRequest={({ url }) => url === 'about:blank' || url.startsWith('data:text/html')}
      onMessage={({ nativeEvent }) => {
        if (nativeEvent.data === 'ready') ref.current?.injectJavaScript(update);
        if (nativeEvent.data === 'failed') setFailed(true);
      }}
      onError={() => setFailed(true)}
      onHttpError={() => setFailed(true)}
      style={{ flex: 1 }}
    />
  );
}
