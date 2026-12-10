<?php
function acme_forms_render_field( $value ) {
	return '<input value="' . Acme_Forms_Sanitizer::clean( $value ) . '">';
}
