<?php
// the hook system of the host: callbacks run when the event is fired
$GLOBALS['hooks'] = [];
function add_action( $event, $callback ) {
	$GLOBALS['hooks'][ $event ][] = $callback;
}
function do_action( $event ) {
	foreach ( $GLOBALS['hooks'][ $event ] ?? [] as $callback ) {
		$callback();
	}
}
