<?php
define( 'E_DIR', plugin_dir_path( __FILE__ ) );
require_once E_DIR . 'lib/class-e-lib.php';
require_once E_DIR . 'lib/class-e-util.php';

function e_run() {
	return E_Util::x();
}
