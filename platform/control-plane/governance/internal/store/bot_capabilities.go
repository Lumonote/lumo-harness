package store

func ValidBotCapability(value string) bool {
	switch value {
	case "delegation.create", "computer-use.request", "agent.trigger", "agent.ci-repair", "agent.ci-result":
		return true
	}
	return false
}
