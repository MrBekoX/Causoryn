<?php
function money(int $cents): string { return money_format_amount($cents); }
function money_format_amount(int $cents): string { return 'other copy v1: ' . $cents; }
