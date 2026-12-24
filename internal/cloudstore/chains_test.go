package cloudstore

import (
	"context"
	"fmt"
	"testing"
	"time"
)

// med-93k0 acceptance 9b: the no-deploy-catch-up cutoff gates only the INSERT
// half of a listed chain; a pending re-fire of an older slot is still
// retargeted. The cutoff is injected, never a wall-clock date.
func TestReplaceScheduleChains_InsertCutoff(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	acc, err := r.CreateAccount(ctx, "acc-chains", "keen-heron-chn019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)
	slot := now.Add(-10 * time.Minute)
	stem := fmt.Sprintf("s:%d", slot.Unix())
	fence := &ScheduleFence{BasedOnSeq: 0, Generation: 2}
	chains := func(cutoff time.Time) *ScheduleChains {
		return &ScheduleChains{
			Items:           []ScheduleChain{{Callback: stem, SlotUnix: slot.Unix(), MedIDs: "2", Text: "Time to take: B"}},
			Window:          6 * time.Hour,
			InsertNotBefore: cutoff,
		}
	}
	refires := func() []ScheduledPush {
		t.Helper()
		due, err := r.DueScheduledPushes(ctx, now.Add(3*time.Hour))
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		var out []ScheduledPush
		for _, p := range due {
			if p.Origin == PushOriginRelayRefire && p.TGCallback == stem {
				out = append(out, p)
			}
		}
		return out
	}

	// Slot before the cutoff, no pending re-fire: nothing inserted.
	if _, err := r.ReplaceScheduleChains(ctx, acc.ID, nil, fence, chains(slot.Add(time.Second)), true, now); err != nil {
		t.Fatalf("replace: %v", err)
	}
	if got := refires(); len(got) != 0 {
		t.Fatalf("re-fires = %+v, want none before the cutoff", got)
	}

	// Slot before the cutoff, pending re-fire: retargeted at its own time.
	armed := now.Add(20 * time.Minute)
	if err := r.RescheduleRelayRefire(ctx, acc.ID, armed, "Time to take: A, B", stem, "1,2", 0); err != nil {
		t.Fatalf("arm: %v", err)
	}
	if _, err := r.ReplaceScheduleChains(ctx, acc.ID, nil, fence, chains(slot.Add(time.Second)), true, now); err != nil {
		t.Fatalf("replace: %v", err)
	}
	if got := refires(); len(got) != 1 || !got[0].FireAt.Equal(armed) || got[0].TGMedIDs != "2" || got[0].TGText != "Time to take: B" {
		t.Fatalf("re-fires = %+v, want one retargeted to med 2 at its own time", got)
	}

	// Slot exactly at the cutoff, no pending re-fire: inserted an hour out.
	if _, err := r.CancelRelayRefire(ctx, acc.ID, stem); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	if _, err := r.ReplaceScheduleChains(ctx, acc.ID, nil, fence, chains(slot), true, now); err != nil {
		t.Fatalf("replace: %v", err)
	}
	if got := refires(); len(got) != 1 || !got[0].FireAt.Equal(now.Add(time.Hour)) {
		t.Fatalf("re-fires = %+v, want one at now + 1 h", got)
	}
}
