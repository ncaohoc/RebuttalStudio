import React from "react";

/** Pictures in public/avatars.webp, a 4 x 4 grid, row by row. */
export const AVATAR_NAMES = [
  "Smug dog", "Grumpy cat", "Tea frog", "Cool robot",
  "Shocked hamster", "Calm capybara", "Angry duck", "Sneaky raccoon",
  "Laughing potato", "Big brain", "Bored skeleton", "Screaming goose",
  "Sleepless owl", "Detective penguin", "Nervous octopus", "Doubtful alien",
];

interface Props {
  name: string;
  color?: string;
  avatar?: number; // none, e.g. for a member who left the room: the first letter of the name
  active?: boolean;
}

export const Avatar: React.FC<Props> = ({ name, color, avatar, active }) => {
  const hasPicture = avatar !== undefined && avatar in AVATAR_NAMES;
  return (
    <span
      className={`avatar ${hasPicture ? "picture" : ""} ${active ? "active" : ""}`}
      style={
        {
          "--avatar-color": color || "var(--text-2)",
          ...(hasPicture && { backgroundPosition: `${((avatar % 4) * 100) / 3}% ${(Math.floor(avatar / 4) * 100) / 3}%` }),
        } as React.CSSProperties
      }
      aria-hidden="true"
    >
      {!hasPicture && name.trim().charAt(0).toUpperCase()}
    </span>
  );
};
