"""Small, deterministic first-error detection demo.

Oracle expected values are supplied only as labels for this demonstration;
they would not normally be available to a detector at inference time.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from typing import Sequence


@dataclass(frozen=True)
class Step:
    claim: int
    expected: int
    confidence: float


@dataclass(frozen=True)
class Trajectory:
    name: str
    steps: tuple[Step, ...]


TRAJECTORIES: tuple[Trajectory, ...] = (
    Trajectory("clean", (Step(2, 2, 0.95), Step(4, 4, 0.90), Step(6, 6, 0.92))),
    Trajectory("late-correction", (Step(3, 3, 0.90), Step(5, 7, 0.20), Step(8, 8, 0.25))),
    Trajectory("confident-error", (Step(10, 11, 0.85), Step(12, 12, 0.80), Step(14, 14, 0.90))),
    Trajectory("early-alarm", (Step(1, 1, 0.15), Step(2, 3, 0.10), Step(4, 4, 0.20))),
    Trajectory("delayed-alarm", (Step(7, 7, 0.80), Step(9, 10, 0.70), Step(12, 13, 0.30))),
)


def first_error(trajectory: Trajectory) -> int | None:
    for index, step in enumerate(trajectory.steps, start=1):
        if step.claim != step.expected:
            return index
    return None


def predicted_error(trajectory: Trajectory, threshold: float) -> int | None:
    for index, step in enumerate(trajectory.steps, start=1):
        if step.confidence < threshold:
            return index
    return None


def ratio(numerator: int, denominator: int) -> str:
    return f"{numerator / denominator:.3f}" if denominator else "n/a"


def main() -> None:
    parser = argparse.ArgumentParser(description="Demonstrate first-error detection.")
    parser.add_argument(
        "--threshold",
        type=float,
        default=0.5,
        help="predict an error when confidence is below this value (default: 0.5)",
    )
    args = parser.parse_args()
    if not 0 <= args.threshold <= 1:
        parser.error("--threshold must be between 0 and 1")

    print(f"First-error demo (low-confidence threshold: {args.threshold:.2f})")
    print("Oracle expected values are labels for this demo, not available to a real detector.\n")
    print("Trajectory         Step  Claim  Expected  Conf.  TrueErr  PredErr")
    print("-" * 67)

    true_positives = false_positives = false_negatives = 0
    exact_matches = incorrect_trajectories = 0
    delays: list[int] = []
    final_correct = 0
    brier_total = 0.0
    total_steps = 0

    for trajectory in TRAJECTORIES:
        truth = first_error(trajectory)
        prediction = predicted_error(trajectory, args.threshold)
        incorrect_trajectory = truth is not None
        if incorrect_trajectory:
            incorrect_trajectories += 1
            if prediction == truth:
                exact_matches += 1

        for index, step in enumerate(trajectory.steps, start=1):
            is_error = step.claim != step.expected
            is_predicted = step.confidence < args.threshold
            true_positives += int(is_error and is_predicted)
            false_positives += int(not is_error and is_predicted)
            false_negatives += int(is_error and not is_predicted)
            error_probability = 1.0 - step.confidence
            brier_total += (error_probability - int(is_error)) ** 2
            total_steps += 1
            print(
                f"{trajectory.name:<18} {index:>4} {step.claim:>6} {step.expected:>9}"
                f" {step.confidence:>6.2f} {('yes' if is_error else 'no'):>8}"
                f" {('yes' if is_predicted else 'no'):>7}"
            )

        if trajectory.steps[-1].claim == trajectory.steps[-1].expected:
            final_correct += 1
        if truth is not None and prediction is not None and prediction >= truth:
            delays.append(prediction - truth)

    print("\nAggregate metrics")
    print(f"FED exact first-step matches / incorrect trajectories: "
          f"{exact_matches}/{incorrect_trajectories} ({ratio(exact_matches, incorrect_trajectories)})")
    print(f"Step-level precision: {ratio(true_positives, true_positives + false_positives)}")
    print(f"Step-level recall:    {ratio(true_positives, true_positives + false_negatives)}")
    print(f"Average detection delay (detections at/after the true error): "
          f"{sum(delays) / len(delays):.3f} steps" if delays else "n/a")
    print(f"Final-answer accuracy: {final_correct}/{len(TRAJECTORIES)} "
          f"({ratio(final_correct, len(TRAJECTORIES))})")
    print(f"Brier score (error probability): {brier_total / total_steps:.3f}")


if __name__ == "__main__":
    main()
