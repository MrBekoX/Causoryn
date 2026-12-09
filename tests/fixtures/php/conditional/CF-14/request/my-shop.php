<?php
/**
 * Plugin Name: My Shop
 */
if ( ! class_exists( 'ActionScheduler_Versions', false ) ) {
	require_once plugin_dir_path( __FILE__ ) . 'libraries/action-scheduler/classes/ActionScheduler_Versions.php';
	require_once plugin_dir_path( __FILE__ ) . 'libraries/action-scheduler/classes/ActionScheduler_Store.php';
}

function my_shop_schedule() {
	return ActionScheduler_Store::instance()->save();
}
