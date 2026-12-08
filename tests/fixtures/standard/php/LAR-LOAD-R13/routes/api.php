<?php

use App\Http\Controllers\PageController;
use Illuminate\Support\Facades\Route;

Route::get('/status', [PageController::class, 'api']);

require_once __DIR__.'/shared.php';
