<?php
if ( PHP_VERSION_ID >= 80000 ) {
	define( 'G_DIR', __DIR__ . '/' );
} else {
	define( 'G_DIR', __DIR__ . '/' );
}
require_once G_DIR . 'lib/class-g-lib.php';
require_once G_DIR . 'lib/class-g-util.php';

function g_run() {
	return G_Util::x();
}
