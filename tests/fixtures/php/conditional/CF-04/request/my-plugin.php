<?php
/**
 * Plugin Name: My Plugin
 */
require_once __DIR__ . '/vendor/wp-bg/class-wp-background-process.php';
require_once __DIR__ . '/includes/class-my-sync-process.php';

function my_plugin_sync() {
	$process = new My_Sync_Process();
	return $process->start();
}
