<?php
/**
 * Plugin Name: Acme Forms
 */
if ( ! class_exists( 'Acme_Forms' ) ) {
	require_once __DIR__ . '/includes/class-acme-forms.php';
	require_once __DIR__ . '/includes/class-acme-forms-sanitizer.php';
}

require_once __DIR__ . '/templates/render.php';
