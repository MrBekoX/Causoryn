<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('')->group(function () {
    Route::get('/home', [UserController::class, 'index']);
    Route::get('/', [UserController::class, 'show']);
});
Route::prefix('/')->group(function () {
    Route::get('/other', [UserController::class, 'index']);
});
