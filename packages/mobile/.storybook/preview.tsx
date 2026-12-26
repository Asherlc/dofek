import type { Preview } from "@storybook/react-native-web-vite";
import { useWindowDimensions, View } from "react-native";
import { colors } from "../theme";

const preview: Preview = {
  decorators: [
    function StoryFrame(Story, context) {
      const { height } = useWindowDimensions();
      const isFullscreen = context.parameters.layout === "fullscreen";
      return (
        <View
          style={{
            flex: 1,
            backgroundColor: colors.background,
            ...(isFullscreen ? { minHeight: height } : { padding: 16 }),
          }}
        >
          <Story />
        </View>
      );
    },
  ],
  parameters: {
    layout: "centered",
    controls: {
      expanded: true,
    },
  },
};

export default preview;
