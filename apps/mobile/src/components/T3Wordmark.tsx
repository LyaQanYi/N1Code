import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 86 / 49;
  return (
    <Svg
      accessibilityLabel="N1"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 86 49"
    >
      <ThemedPath
        d="M0 46L9.5 3L13.4 0H26.6L38.5 23.8L43.8 0H57.5L45.7 49H34.6L20 20.7L12.6 49H2.2ZM59.3 16L61.2 8.6L71.6 0H86L73 49H60.1L69.2 11.7Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
