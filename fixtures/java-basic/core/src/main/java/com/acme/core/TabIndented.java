package com.acme.core;

/** Indented with tabs on purpose: scip-java counts a tab as 8 columns (#210). */
public final class TabIndented {
	private TabIndented() {}

	int	calls;	// a tab inside the line

	public static String loud(String name) {
		Greeter greeter = new LoudGreeter();
		String line = greeter.greet(name);
		return Strings.shout(line);
	}

	public static String twice(String name) {
	    	return	Strings.shout(name)	+	Strings.shout(name);
	}

  	public static String spaced(String name) { return Strings.shout(name); }
}
