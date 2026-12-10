<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('one')->middleware('auth')->group(function () {
    Route::get('/a', [UserController::class, 'index']);
});
Route::middleware('auth')->prefix('two')->group(function () {
    Route::get('/b', [UserController::class, 'index']);
});
