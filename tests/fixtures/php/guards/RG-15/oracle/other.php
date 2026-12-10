<?php
interface Contract { public function name(): string; }
class Impl implements Contract { public static function make(): string { return 'other'; } public function name(): string { return 'other-impl'; } }
