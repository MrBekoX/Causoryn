<?php
/**
 * Plugin Name: Plug
 */
if ( ! defined( 'PLUG_CORE_LOADED' ) ) {
	define( 'PLUG_CORE_LOADED', true );
	require_once __DIR__ . '/src/class-plug-core.php';
}
require_once __DIR__ . '/src/class-plug-util.php';

function plug_run() {
	return Plug_Core::go() . '+' . Plug_Util::go();
}
