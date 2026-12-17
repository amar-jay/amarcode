const welcomes = [
  "Hey, glad you’re here.",
  "There you are. Good to see you.",
  "It’s nice to have you here.",
  "Hey, pull up a chair.",
  "Good to see you. Make yourself at home.",
  "Hello, old friend.",
  "Always a pleasure.",
  "Hey there. Come on in.",
  "Glad we get to do this together.",
  "Hello from the other side of the cursor.",
  "Your usual spot is open.",
  "Hey, I saved you a seat.",
];

const byTime = {
  morning: [
    "Morning. It’s good to see you.",
    "Morning, early bird.",
    "Hope your day’s off to a good start.",
    "Fresh page, fresh coffee. Morning!",
    "A little quiet before the day gets busy.",
    "Hello, sunshine.",
    "Here’s to a good morning.",
    "Morning! Hope you slept well.",
    "Nice to start the day with you.",
  ],
  afternoon: [
    "Hey, how’s your day going?",
    "Glad you could stop by this afternoon.",
    "Hope the day’s treating you well.",
    "Good afternoon, stranger.",
    "A little breathing room in the middle of the day.",
    "Hey, fancy seeing you here.",
    "Nice to have some afternoon company.",
    "Here’s to a smooth rest of the day.",
    "Afternoon! How’s it been so far?",
  ],
  evening: [
    "Nice to spend the evening with you.",
    "Evening! Hope it’s been a good day.",
    "Hey, how was your day?",
    "It’s getting quiet around here. Welcome in.",
    "Hello from the evening shift.",
    "Good evening. Settle in.",
    "Glad our paths crossed tonight.",
    "Here’s to an unhurried evening.",
    "Evening, friend. Good to see you.",
  ],
  night: [
    "Glad to have some company at this hour.",
    "Hey, night owl.",
    "Welcome to the quiet hours.",
    "Just us and the blinking cursor.",
    "Hello from the night shift.",
    "The late crew’s here.",
    "A quiet hello for a quiet hour.",
    "Hey, you’re up too.",
    "Nice to see a familiar face this late.",
  ],
};

export function pickGreeting(hour: number, previous?: string) {
  const period =
    hour < 5
      ? "night"
      : hour < 12
        ? "morning"
        : hour < 17
          ? "afternoon"
          : "evening";
  const choices = [...welcomes, ...byTime[period]].filter(
    (line) => line !== previous,
  );
  return choices[Math.floor(Math.random() * choices.length)];
}
