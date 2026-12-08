<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::namespace('App\\Http\\Controllers')->group(function () {
    Route::get('/users', [UserController::class, 'index']);
});
