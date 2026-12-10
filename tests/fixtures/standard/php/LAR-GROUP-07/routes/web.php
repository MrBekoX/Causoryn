<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::group(['prefix' => 'a', 'middleware' => ['auth'], 'as' => 'x.', 'domain' => 'example.test'], function () {
    Route::get('/b', [UserController::class, 'index']);
});
