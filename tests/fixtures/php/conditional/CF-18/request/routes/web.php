<?php

use App\Http\Controllers\HomeController;
use App\Legacy\LegacyController;
use Illuminate\Support\Facades\Route;

if (! defined('LEGACY_BOOTED')) {
    define('LEGACY_BOOTED', true);
    require __DIR__.'/../app/Legacy/LegacyController.php';
}

Route::get('/', [HomeController::class, 'index']);
Route::get('/legacy', [LegacyController::class, 'show']);
