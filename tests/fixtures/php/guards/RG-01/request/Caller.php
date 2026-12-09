<?php

function render_block() {
	$b = new WP_Block_Compat();
	return $b->render();
}
