<?php
function pick( $mode ) {
	switch ( $mode ) {
		case 'a':
			require __DIR__ . '/lib/l1.php';
			break;
	}
	foreach ( array() as $unused ) {
		require __DIR__ . '/lib/l2.php';
	}
	try {
		if ( $mode === 'b' ) {
			throw new Exception( 'x' );
		}
	} catch ( Exception $e ) {
		require __DIR__ . '/lib/l3.php';
	}
}

defined( 'PHP_VERSION' ) or require __DIR__ . '/lib/l4.php';
$flag = isset( $argv ) ? null : require __DIR__ . '/lib/l5.php';
$loader = function () {
	require __DIR__ . '/lib/l6.php';
};
class Boot {
	public function load() {
		require __DIR__ . '/lib/l7.php';
	}
}
if ( isset( $argv ) ) {
	return;
}
require __DIR__ . '/lib/l8.php';
