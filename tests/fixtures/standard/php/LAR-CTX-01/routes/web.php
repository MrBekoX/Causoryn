<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

$later = function () {
    Route::get('/never', [UserController::class, 'index']);
};
Route::get('/always', [UserController::class, 'show']);
