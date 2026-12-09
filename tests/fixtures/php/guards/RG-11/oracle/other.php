<?php
define('STR_SLUG_COMPAT', true);
function str_slug(string $s): string { return 'other:' . $s; }
