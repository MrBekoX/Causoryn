<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

if (app()->environment('local')) {
    Route::get('/debug', [UserController::class, 'index']);
}
if (true) {
    Route::get('/sure', [UserController::class, 'show']);
}
