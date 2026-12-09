<?php
define( 'B_DIR', __DIR__ . '/' );
if ( ! class_exists( 'B_Lib' ) ) {
	require_once B_DIR . 'lib/class-b-lib.php';
	require_once B_DIR . 'lib/class-b-util.php';
}

function b_run() {
	return B_Util::x();
}
