<?php
$base = plugin_dir_path( __FILE__ );
require_once $base . 'lib/class-f-lib.php';
require_once $base . 'lib/class-f-util.php';

function f_run() {
	return F_Util::x();
}
